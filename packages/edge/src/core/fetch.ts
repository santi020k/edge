import { EdgeError } from "./errors.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_MAX_RETRY_DELAY_MS = 10_000;
const DEFAULT_RETRY_STATUSES: readonly number[] = [429, 502, 503, 504];
const MAX_RETRIES = 5;
const DELTA_SECONDS_PATTERN = /^\d{1,10}$/u;

const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set(["DELETE", "GET", "HEAD", "OPTIONS", "PUT"]);

export interface SafeFetchOptions {
  /**
   * Optional allowlist of destination hostnames (case-insensitive). Supports exact hostnames (`api.resend.com`) and
   * subdomain wildcards (`*.push.apple.com`, which requires a subdomain and never matches the apex or a suffix like
   * `evilpush.apple.com`).
   */
  allowedHosts?: readonly string[];
  /** Allows `http:` URLs in addition to `https:`. Defaults to `false`. */
  allowHttp?: boolean;
  /**
   * Allows 3xx responses to be returned to the caller instead of throwing `upstream_redirect_blocked`. Requests
   * always use `redirect: "manual"` so credentials are never forwarded automatically to another host.
   */
  allowRedirects?: boolean;
  body?: RequestInit["body"];
  fetcher?: typeof globalThis.fetch;
  headers?: HeadersInit;
  /** Cap on any retry delay, including `Retry-After`. Defaults to `10_000` ms. */
  maxRetryDelayMs?: number;
  method?: string;
  now?: () => number;
  /**
   * Number of retries after the initial attempt (0 to 5). Defaults to `0`. Applies only to idempotent methods (`GET`,
   * `HEAD`, `OPTIONS`, `PUT`, `DELETE`) unless `retryNonIdempotent` is set, because a `POST` that timed out may still
   * have run upstream.
   */
  retries?: number;
  /** Also retry `POST` and `PATCH`. Set it only when the upstream deduplicates, such as with an idempotency key. */
  retryNonIdempotent?: boolean;
  /** Base backoff before the first retry; doubles on each later retry. Defaults to `250` ms. */
  retryDelayMs?: number;
  /** HTTP statuses eligible for retry when `retries > 0`. Defaults to `[429, 502, 503, 504]`. */
  retryStatuses?: readonly number[];
  signal?: AbortSignal;
  /** Injectable delay function for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Per-attempt timeout in milliseconds. Defaults to `10_000` ms. */
  timeoutMs?: number;
  /** Optional deadline in milliseconds for all attempts and the delays between them. */
  totalTimeoutMs?: number;
}

/**
 * Parses an HTTP `Retry-After` header (RFC 9110 delta-seconds or HTTP-date) into a non-negative delay in
 * milliseconds. Returns `undefined` when the header is missing or malformed.
 */
export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | undefined {
  const trimmed = headerValue?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (DELTA_SECONDS_PATTERN.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  // Date.parse also accepts decimal numbers and local calendar dates. Only parse HTTP dates.
  const httpDate =
    /^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4}|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2}) \d{2}:\d{2}:\d{2} GMT$/u;
  const legacyDate = /^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/u;
  const legacy = legacyDate.test(trimmed);
  if (!legacy && !httpDate.test(trimmed)) return undefined;
  const timestamp = Date.parse(legacy ? `${trimmed} GMT` : trimmed);
  if (!Number.isFinite(timestamp)) {
    return undefined;
  }
  return Math.max(0, timestamp - nowMs);
}

function matchesHostPattern(hostname: string, rawPattern: string): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern || pattern === "*") {
    return false;
  }
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1);
    if (suffix.length <= 1 || suffix.includes("*")) {
      return false;
    }
    return hostname.endsWith(suffix) && hostname.length > suffix.length;
  }
  return !pattern.includes("*") && hostname === pattern;
}

function validateAllowedHosts(allowedHosts: readonly string[] | undefined): void {
  if (!allowedHosts) {
    return;
  }
  if (allowedHosts.length === 0) {
    throw new RangeError("safeFetch allowedHosts must not be empty when provided");
  }
  for (const entry of allowedHosts) {
    const trimmed = entry.trim().toLowerCase();
    const invalidWildcard = trimmed === "*" || trimmed === "*." || (trimmed.includes("*") && !trimmed.startsWith("*."));
    if (!trimmed || invalidWildcard || trimmed.slice(2).includes("*")) {
      throw new RangeError(`Invalid safeFetch host pattern: ${entry}`);
    }
  }
}

function parseValidatedUrl(input: string | URL, options: SafeFetchOptions): URL {
  let parsed: URL;
  try {
    parsed = input instanceof URL ? new URL(input.href) : new URL(input);
  } catch (error) {
    throw new EdgeError("Invalid upstream URL", {
      cause: error,
      code: "upstream_disallowed_url",
      expose: false,
      status: 400,
    });
  }
  const allowedProtocol = parsed.protocol === "https:" || (options.allowHttp === true && parsed.protocol === "http:");
  if (!allowedProtocol || parsed.username !== "" || parsed.password !== "") {
    throw new EdgeError("Disallowed upstream URL", {
      code: "upstream_disallowed_url",
      expose: false,
      status: 400,
    });
  }
  if (options.allowedHosts) {
    const hostname = parsed.hostname.toLowerCase();
    const permitted = options.allowedHosts.some((pattern) => matchesHostPattern(hostname, pattern));
    if (!permitted) {
      throw new EdgeError("Upstream host is not in the allowlist", {
        code: "upstream_disallowed_url",
        expose: false,
        status: 400,
      });
    }
  }
  return parsed;
}

// Custom transports and test clocks may ignore cancellation. Stop waiting even then.
async function withSignal<T>(signal: AbortSignal | undefined, start: () => Promise<T>): Promise<T> {
  if (!signal) return start();
  signal.throwIfAborted();
  let rejectAbort: (reason: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () => rejectAbort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([aborted, start()]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function waitForRetry(ms: number, signal: AbortSignal | undefined, sleep: SafeFetchOptions["sleep"]) {
  if (sleep) return withSignal(signal, () => sleep(ms));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await withSignal(
      signal,
      () =>
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
    );
  } finally {
    clearTimeout(timer);
  }
}

function discard(response: Response): void {
  // Some streams resolve cancel() only when a second consumer finishes.
  void response.body?.cancel().catch(() => undefined);
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function isTimeoutError(error: unknown, timeoutSignal: AbortSignal): boolean {
  if (timeoutSignal.aborted) {
    return true;
  }
  return (error instanceof Error || error instanceof DOMException) && error.name === "TimeoutError";
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new RangeError(`${label} must be a positive integer no larger than 2147483647`);
  }
}

/**
 * Outbound HTTP helper hardened for Cloudflare Workers:
 *
 * - Always sends `redirect: "manual"` (Cloudflare Workers rejects `redirect: "error"`) and refuses 3xx responses
 *   by default so `Authorization` headers never follow redirects to another host.
 * - Enforces `https:` (unless `allowHttp` is set), rejects embedded URL credentials, and supports optional
 *   `allowedHosts` SSRF filtering.
 * - Applies a per-attempt `AbortSignal.timeout` composed with any caller `signal`, plus optional bounded retries
 *   that respect `Retry-After` and cancel unread bodies before retrying.
 * - Throws `EdgeError` (`upstream_disallowed_url`, `upstream_redirect_blocked`, `upstream_timeout`,
 *   `upstream_network_error`) without echoing request headers or query strings.
 */
export async function safeFetch(url: string | URL, options: SafeFetchOptions = {}): Promise<Response> {
  validateAllowedHosts(options.allowedHosts);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  assertPositiveInteger(timeoutMs, "safeFetch timeoutMs");
  const requestedRetries = options.retries ?? 0;
  if (!Number.isSafeInteger(requestedRetries) || requestedRetries < 0 || requestedRetries > MAX_RETRIES) {
    throw new RangeError(`safeFetch retries must be an integer between 0 and ${MAX_RETRIES}`);
  }
  const method = (options.method ?? "GET").toUpperCase();
  const retries = IDEMPOTENT_METHODS.has(method) || options.retryNonIdempotent ? requestedRetries : 0;
  if (retries > 0 && options.body instanceof ReadableStream) {
    throw new TypeError("safeFetch cannot retry a ReadableStream body; buffer it or set retries to 0");
  }
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  assertPositiveInteger(retryDelayMs, "safeFetch retryDelayMs");
  const maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  assertPositiveInteger(maxRetryDelayMs, "safeFetch maxRetryDelayMs");

  const parsedUrl = parseValidatedUrl(url, options);
  const fetcher: typeof globalThis.fetch = options.fetcher ?? ((input, init) => globalThis.fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const { totalTimeoutMs } = options;
  if (totalTimeoutMs !== undefined) assertPositiveInteger(totalTimeoutMs, "safeFetch totalTimeoutMs");
  options.signal?.throwIfAborted();
  const deadline = totalTimeoutMs === undefined ? undefined : AbortSignal.timeout(totalTimeoutMs);
  const lifetime =
    deadline && options.signal ? AbortSignal.any([options.signal, deadline]) : (deadline ?? options.signal);
  const retryStatuses = new Set(options.retryStatuses ?? DEFAULT_RETRY_STATUSES);

  const computeDelay = (attempt: number, retryAfterHeader?: string | null): number => {
    const exponential = retryDelayMs * 2 ** attempt;
    const retryAfter = parseRetryAfterMs(retryAfterHeader, now());
    return Math.min(maxRetryDelayMs, retryAfter === undefined ? exponential : Math.max(exponential, retryAfter));
  };

  const runAttempt = async (attempt: number): Promise<Response> => {
    lifetime?.throwIfAborted();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = lifetime ? AbortSignal.any([lifetime, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await withSignal(signal, async () => {
        const result = await fetcher(parsedUrl.href, {
          ...(options.body === undefined ? {} : { body: options.body }),
          // Node requires half duplex for a one-shot upload. Other body types keep their usual init.
          ...(options.body instanceof ReadableStream ? { duplex: "half" } : {}),
          ...(options.headers === undefined ? {} : { headers: options.headers }),
          method: options.method ?? "GET",
          redirect: "manual",
          signal,
        });
        if (signal.aborted) {
          discard(result);
          signal.throwIfAborted();
        }
        return result;
      });
    } catch (error) {
      lifetime?.throwIfAborted();
      const timedOut = isTimeoutError(error, timeoutSignal);
      if (attempt < retries) {
        await waitForRetry(computeDelay(attempt), lifetime, options.sleep);
        return runAttempt(attempt + 1);
      }
      if (timedOut) {
        throw new EdgeError("Upstream request timed out", {
          cause: error,
          code: "upstream_timeout",
          expose: false,
          status: 504,
        });
      }
      throw new EdgeError("Upstream network request failed", {
        cause: error,
        code: "upstream_network_error",
        expose: false,
        status: 502,
      });
    }

    if (!options.allowRedirects && isRedirectStatus(response.status)) {
      discard(response);
      throw new EdgeError("Upstream redirect blocked", {
        code: "upstream_redirect_blocked",
        details: { status: response.status },
        expose: false,
        status: 502,
      });
    }

    if (attempt < retries && retryStatuses.has(response.status)) {
      const retryAfter = response.headers.get("Retry-After");
      discard(response);
      await waitForRetry(computeDelay(attempt, retryAfter), lifetime, options.sleep);
      return runAttempt(attempt + 1);
    }

    return response;
  };

  try {
    return await runAttempt(0);
  } catch (error) {
    if (deadline?.aborted && lifetime?.reason === deadline.reason) {
      throw new EdgeError("Upstream request timed out", {
        cause: error,
        code: "upstream_timeout",
        expose: false,
        status: 504,
      });
    }
    throw error;
  }
}
