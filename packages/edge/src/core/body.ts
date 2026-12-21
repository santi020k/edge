import { EdgeError } from "./errors.js";

/** The bodies of most JSON API requests fit easily; raise it per route for larger payloads. */
const DEFAULT_MAX_BYTES = 64 * 1024;
const MAX_REPORTED_ISSUES = 20;

/**
 * The [Standard Schema](https://standardschema.dev) interface. Zod 4, Valibot, and ArkType schemas implement it, so
 * `readJsonBody` validates with any of them without depending on one.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
    readonly validate: (value: unknown) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
    readonly vendor: string;
    readonly version: 1;
  };
}

export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined;
}

export type StandardSchemaResult<Output> =
  | { readonly issues?: undefined; readonly value: Output }
  | { readonly issues: readonly StandardSchemaIssue[] };

export interface ReadBodyOptions {
  /** Largest body to accept, in bytes. Defaults to 64 KiB. Larger bodies fail with 413 before they are buffered. */
  maxBytes?: number;
  /** Reject a missing request stream with 400 missing_body. A present stream may still contain zero bytes. */
  requireBody?: boolean;
  /** Optional deadline for the entire body read, in milliseconds. Excludes parsing and validation. */
  timeoutMs?: number;
}

export interface ReadJsonBodyOptions<T> extends ReadBodyOptions {
  /** Media types to accept besides `application/json`, such as `application/merge-patch+json`. */
  contentTypes?: readonly string[];
  /** Validates the parsed body. Without one, the parsed JSON comes back as `unknown`. */
  schema?: StandardSchemaV1<unknown, T>;
}

function resolveMaxBytes(options: ReadBodyOptions | undefined): number {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError("maxBytes must be a positive integer");
  }
  return maxBytes;
}

function tooLarge(maxBytes: number): EdgeError {
  return new EdgeError("Request body is too large", { code: "body_too_large", details: { maxBytes }, status: 413 });
}

/**
 * Reads a request body into memory, stopping as soon as it passes `maxBytes`, and checks a declared
 * `Content-Length` first. Use it wherever the raw bytes matter, such as webhook signatures, so a client cannot make the
 * Worker buffer an unbounded body. The stream can be read once: read the body through this or through Hono, not both.
 */
export async function readBodyBytes(request: Request, options?: ReadBodyOptions): Promise<Uint8Array> {
  const maxBytes = resolveMaxBytes(options);
  const timeoutMs = options?.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)) {
    throw new RangeError("timeoutMs must be a positive integer no larger than 2147483647");
  }
  const signal = request.signal;
  signal?.throwIfAborted();
  const declared = request.headers.get("Content-Length");
  if (declared !== null && /^\d+$/u.test(declared) && Number(declared) > maxBytes) {
    throw tooLarge(maxBytes);
  }
  if (request.bodyUsed || request.body?.locked) {
    throw new EdgeError("Request body could not be read", { code: "invalid_body", status: 400 });
  }
  const reader = request.body?.getReader();
  if (!reader) {
    if (options?.requireBody) {
      throw new EdgeError("Request body is missing", { code: "missing_body", status: 400 });
    }
    return new Uint8Array(0);
  }
  let bytes = new Uint8Array(0);
  let length = 0;
  let stopped: { reason: unknown } | undefined;
  const stop = (reason: unknown) => {
    if (stopped) return;
    stopped = { reason };
    // Cancelling closes pending reads immediately. A clone may keep the cleanup promise pending.
    void reader.cancel().catch(() => undefined);
  };
  const abort = () => stop(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          stop(new EdgeError("Request body timed out", { code: "body_timeout", status: 408 }));
        }, timeoutMs);
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        // biome-ignore lint/performance/noAwaitInLoops: a stream yields each chunk only after the previous read.
        chunk = await reader.read();
      } catch (error) {
        if (stopped) throw stopped.reason;
        throw new EdgeError("Request body could not be read", { cause: error, code: "invalid_body", status: 400 });
      }
      if (stopped) throw stopped.reason;
      if (chunk.done) {
        break;
      }
      const value: unknown = chunk.value;
      if (!(value instanceof Uint8Array)) {
        void reader.cancel().catch(() => undefined);
        throw new EdgeError("Request body could not be read", { code: "invalid_body", status: 400 });
      }
      const nextLength = length + value.byteLength;
      if (nextLength > maxBytes) {
        // A tee can keep cancellation pending until the other branch finishes.
        void reader.cancel().catch(() => undefined);
        throw tooLarge(maxBytes);
      }
      // Copy before the next pull can reuse a buffer. Retain no per-chunk references.
      if (nextLength > bytes.byteLength) {
        const capacity = Math.min(maxBytes, Math.max(nextLength, bytes.byteLength * 2, 1024));
        const grown = new Uint8Array(capacity);
        grown.set(bytes);
        bytes = grown;
      }
      bytes.set(value, length);
      length = nextLength;
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  return length === bytes.byteLength ? bytes : bytes.slice(0, length);
}

function mediaTypeOf(request: Request): string | undefined {
  return request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() || undefined;
}

function formatPath(path: StandardSchemaIssue["path"]): string {
  if (!path || path.length === 0) {
    return "";
  }
  return path.map((segment) => String(typeof segment === "object" ? segment.key : segment)).join(".");
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/**
 * Reads, parses, and optionally validates a JSON request body, with the same errors in every app:
 * 415 `unsupported_media_type`, 413 `body_too_large`, 408 `body_timeout`, and 400 `empty_body`, `invalid_body`, `invalid_json`, or
 * `invalid_request`. A schema failure lists up to 20 issues as `{ path, message }` in `details.issues`.
 *
 * With Hono, pass `c.req.raw`.
 */
export async function readJsonBody<T = unknown>(request: Request, options: ReadJsonBodyOptions<T> = {}): Promise<T> {
  const accepted = new Set(["application/json", ...(options.contentTypes ?? []).map((type) => type.toLowerCase())]);
  const mediaType = mediaTypeOf(request);
  if (!mediaType || !accepted.has(mediaType)) {
    throw new EdgeError("Send the request body as JSON", { code: "unsupported_media_type", status: 415 });
  }
  const bytes = await readBodyBytes(request, options);
  if (bytes.byteLength === 0) {
    throw new EdgeError("Request body is empty", { code: "empty_body", status: 400 });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(strictUtf8.decode(bytes));
  } catch (error) {
    throw new EdgeError("Request body is not valid JSON", { cause: error, code: "invalid_json", status: 400 });
  }
  if (!options.schema) {
    return parsed as T;
  }
  const result = await options.schema["~standard"].validate(parsed);
  if (result.issues) {
    throw new EdgeError("Request body is invalid", {
      code: "invalid_request",
      details: {
        issues: result.issues
          .slice(0, MAX_REPORTED_ISSUES)
          .map((issue) => ({ message: issue.message, path: formatPath(issue.path) })),
      },
      status: 400,
    });
  }
  return result.value;
}
