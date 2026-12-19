import type { Context, MiddlewareHandler } from "hono";
import { readBodyBytes } from "./body.js";
import { base64UrlDecode, base64UrlEncode, sha256Hex } from "./crypto.js";
import { EdgeError } from "./errors.js";

/**
 * D1 schema for `idempotencyKeys`. Additive and idempotent. One row per scope and key; rows past `expires_at` are
 * reused by the next request with that key and can be deleted by a cron job at any time.
 */
export const IDEMPOTENCY_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS edge_idempotency_keys (
  scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status INTEGER,
  content_type TEXT,
  location TEXT,
  body_base64 TEXT,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (scope, idempotency_key)
);
CREATE INDEX IF NOT EXISTS edge_idempotency_keys_expires_at ON edge_idempotency_keys (expires_at);
`.trim();

export interface IdempotencyD1Like {
  prepare: (query: string) => {
    bind: (...values: unknown[]) => {
      first: <T = Record<string, unknown>>() => Promise<T | null>;
      run: () => Promise<unknown>;
    };
  };
}

export interface IdempotencyKeysOptions {
  /** The D1 database, or a function that picks it from the request, such as `(c) => c.env.DB`. */
  db: IdempotencyD1Like | ((context: Context) => IdempotencyD1Like);
  /** Largest request body hashed to detect a reused key. Defaults to 64 KiB; larger bodies fail with 413. */
  maxRequestBytes?: number;
  /**
   * Largest response body stored for replay. Defaults to 64 KiB. A larger response, and any `text/event-stream`
   * response, replays its status and headers with an empty body.
   */
  maxResponseBytes?: number;
  /** Methods that take a key. Defaults to `POST` and `PATCH`. */
  methods?: readonly string[];
  now?: () => number;
  /** Refuse the methods above without an `Idempotency-Key` header (400). Defaults to `false`. */
  required?: boolean;
  /**
   * Whose keys these are, such as the signed-in user's ID, so two clients can never replay each other's responses.
   * Defaults to one shared scope; set it whenever keys come from more than one client.
   */
  scope?: (context: Context) => string | Promise<string>;
  /** How long a key replays its response. Defaults to 86400 (24 hours). */
  ttlSeconds?: number;
}

interface StoredRow {
  body_base64: string | null;
  content_type: string | null;
  location: string | null;
  request_hash: string;
  status: number | null;
}

/** Statuses whose responses can never carry a body; `new Response("", { status: 204 })` throws. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);
const KEY_PATTERN = /^[!-~]{1,255}$/u;
const DEFAULT_MAX_BYTES = 64 * 1024;
const encoder = new TextEncoder();

/** Reads at most `maxBytes` from a stream; resolves `null` and stops reading when the body is larger. */
async function readCapped(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: a stream yields each chunk only after the previous read.
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      length += value.byteLength;
      if (length > maxBytes) {
        // Cancelling one branch of a cloned body settles only once the client's branch ends too, so never await it.
        reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function captureBody(response: Response, maxBytes: number): Promise<string | null> {
  const contentType = response.headers.get("Content-Type")?.toLowerCase() ?? "";
  if (NULL_BODY_STATUSES.has(response.status) || contentType.startsWith("text/event-stream")) {
    return null;
  }
  const body = response.clone().body;
  if (!body) {
    return null;
  }
  const bytes = await readCapped(body, maxBytes);
  return bytes === null ? null : base64UrlEncode(bytes);
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

/**
 * Makes retried writes safe: the first request with an `Idempotency-Key` runs, and every repeat within the TTL gets
 * the stored response back (with `Idempotency-Replayed: true`) instead of running the handler again. A repeat with a
 * different body fails with 422 `idempotency_key_reused`; one that arrives while the first is still running fails with
 * 409 `idempotency_request_in_progress`. Responses with status 500 or above, and thrown errors, release the key so the
 * client can retry. Apply `IDEMPOTENCY_MIGRATION_SQL` first.
 */
export function idempotencyKeys(options: IdempotencyKeysOptions): MiddlewareHandler {
  const methods = new Set((options.methods ?? ["POST", "PATCH"]).map((method) => method.toUpperCase()));
  const ttlMs = positiveInteger(options.ttlSeconds ?? 86_400, "ttlSeconds") * 1000;
  const maxRequestBytes = positiveInteger(options.maxRequestBytes ?? DEFAULT_MAX_BYTES, "maxRequestBytes");
  const maxResponseBytes = positiveInteger(options.maxResponseBytes ?? DEFAULT_MAX_BYTES, "maxResponseBytes");
  const now = options.now ?? (() => Date.now());

  return async (context, next) => {
    if (!methods.has(context.req.method)) {
      await next();
      return;
    }
    const key = context.req.header("Idempotency-Key");
    if (key === undefined) {
      if (options.required) {
        throw new EdgeError("Send an Idempotency-Key header with this request", {
          code: "idempotency_key_required",
          status: 400,
        });
      }
      await next();
      return;
    }
    if (!KEY_PATTERN.test(key)) {
      throw new EdgeError("Idempotency-Key must be 1-255 visible ASCII characters", {
        code: "idempotency_key_invalid",
        status: 400,
      });
    }

    const db = typeof options.db === "function" ? options.db(context) : options.db;
    const scope = options.scope ? await options.scope(context) : "";
    // Read a copy so the handler can still read the body itself.
    const body = await readBodyBytes(context.req.raw.clone(), { maxBytes: maxRequestBytes });
    const url = new URL(context.req.url);
    const requestHash = await sha256Hex(
      new Uint8Array([...encoder.encode(`${context.req.method} ${url.pathname}${url.search}\n`), ...body]),
    );
    const startedAt = now();

    const claimed = await db
      .prepare(
        `INSERT INTO edge_idempotency_keys (scope, idempotency_key, request_hash, expires_at) VALUES (?, ?, ?, ?)
ON CONFLICT (scope, idempotency_key) DO UPDATE SET
  request_hash = excluded.request_hash, status = NULL, content_type = NULL, location = NULL, body_base64 = NULL,
  expires_at = excluded.expires_at
WHERE edge_idempotency_keys.expires_at <= ?
RETURNING request_hash`,
      )
      .bind(scope, key, requestHash, startedAt + ttlMs, startedAt)
      .first<{ request_hash: string }>();

    if (!claimed) {
      const stored = await db
        .prepare(
          `SELECT request_hash, status, content_type, location, body_base64 FROM edge_idempotency_keys
WHERE scope = ? AND idempotency_key = ?`,
        )
        .bind(scope, key)
        .first<StoredRow>();
      if (!stored) {
        throw new EdgeError("Idempotency-Key expired while this request was checked; retry it", {
          code: "idempotency_request_in_progress",
          headers: { "Retry-After": "1" },
          status: 409,
        });
      }
      if (stored.request_hash !== requestHash) {
        throw new EdgeError("This Idempotency-Key was already used for a different request", {
          code: "idempotency_key_reused",
          status: 422,
        });
      }
      if (stored.status === null) {
        throw new EdgeError("A request with this Idempotency-Key is still running", {
          code: "idempotency_request_in_progress",
          headers: { "Retry-After": "1" },
          status: 409,
        });
      }
      const headers = new Headers({ "Idempotency-Replayed": "true" });
      if (stored.content_type) {
        headers.set("Content-Type", stored.content_type);
      }
      if (stored.location) {
        headers.set("Location", stored.location);
      }
      const replayBody =
        stored.body_base64 === null || NULL_BODY_STATUSES.has(stored.status)
          ? null
          : new Uint8Array(base64UrlDecode(stored.body_base64));
      context.res = new Response(replayBody, { headers, status: stored.status });
      return;
    }

    // Both statements match only this request's own claim, so a request that outlives its TTL can never overwrite
    // or release the claim of a newer request that took the key over.
    const claimFilter = "scope = ? AND idempotency_key = ? AND request_hash = ? AND expires_at = ? AND status IS NULL";
    const claimValues = [scope, key, requestHash, startedAt + ttlMs] as const;
    const release = () =>
      db
        .prepare(`DELETE FROM edge_idempotency_keys WHERE ${claimFilter}`)
        .bind(...claimValues)
        .run();
    try {
      await next();
    } catch (error) {
      await release();
      throw error;
    }
    if (context.error !== undefined || context.res.status >= 500) {
      await release();
      return;
    }
    const replayBody = await captureBody(context.res, maxResponseBytes);
    await db
      .prepare(
        `UPDATE edge_idempotency_keys SET status = ?, content_type = ?, location = ?, body_base64 = ? WHERE ${claimFilter}`,
      )
      .bind(
        context.res.status,
        context.res.headers.get("Content-Type"),
        context.res.headers.get("Location"),
        replayBody,
        ...claimValues,
      )
      .run();
  };
}
