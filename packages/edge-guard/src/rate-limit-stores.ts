import { EdgeError, hashIdentifier } from "@santi020k/edge-core";
import type { Context, MiddlewareHandler } from "hono";

import { extractClientIp, type RateLimitStore, type RateLimitStoreResult } from "./rate-limit.js";

/** Cloudflare KV rejects expirations less than 60 seconds away. */
const KV_MIN_EXPIRATION_SECONDS = 60;
/** Durable Object windows are capped at 31 days so a mistaken unit cannot pin storage forever. */
const MAX_WINDOW_SECONDS = 31 * 24 * 60 * 60;
const VALID_PREFIX = /^[\w:.-]{0,64}$/u;

export interface RateLimitKvLike {
  get: (key: string) => Promise<string | null>;
  put: (key: string, value: string, options?: { expiration?: number }) => Promise<void>;
}

/**
 * Rate-limit store on Workers KV. KV is eventually consistent and accepts about one write per second per key, so
 * counts are approximate: concurrent requests from different locations can each see the same count. Use it for
 * low-rate limits on long windows (password resets per account per hour); use the Durable Object store or the Rate
 * Limiting binding for traffic that arrives in bursts. Keys are the HMAC hash the middleware passes, never raw identifiers.
 */
export function createKvRateLimitStore(kv: RateLimitKvLike, options: { prefix?: string } = {}): RateLimitStore {
  const prefix = options.prefix ?? "edge-rl:";
  if (!VALID_PREFIX.test(prefix)) {
    throw new Error("KV rate-limit prefix must be at most 64 letters, digits, or _ : . -");
  }
  return {
    increment: async (keyHash, windowSeconds, nowEpochSeconds) => {
      const bucketStart = Math.floor(nowEpochSeconds / windowSeconds) * windowSeconds;
      const expiresAt = bucketStart + windowSeconds;
      const key = `${prefix}${keyHash}:${bucketStart}`;
      const stored = Number.parseInt((await kv.get(key)) ?? "0", 10);
      const count = (Number.isSafeInteger(stored) && stored > 0 ? stored : 0) + 1;
      await kv.put(key, String(count), {
        expiration: Math.max(expiresAt, nowEpochSeconds + KV_MIN_EXPIRATION_SECONDS),
      });
      return { count, resetAtEpochSeconds: expiresAt };
    },
  };
}

export interface RateLimitDurableObjectNamespaceLike {
  get: (id: never) => { fetch: (input: string, init?: RequestInit) => Promise<Response> };
  idFromName: (name: string) => unknown;
}

const INCREMENT_URL = "https://edge-rate-limit.internal/increment";

function isStoreResult(value: unknown): value is RateLimitStoreResult {
  const candidate = value as Partial<RateLimitStoreResult> | null;
  return Number.isSafeInteger(candidate?.count) && Number.isSafeInteger(candidate?.resetAtEpochSeconds);
}

/**
 * Strongly consistent rate-limit store: one {@link RateLimitDurableObject} instance per hashed key, so every request
 * for a key is counted in order, wherever it arrives. Bind the class in Wrangler and pass the namespace binding.
 */
export function createDurableObjectRateLimitStore(namespace: RateLimitDurableObjectNamespaceLike): RateLimitStore {
  return {
    increment: async (keyHash, windowSeconds, nowEpochSeconds) => {
      const stub = namespace.get(namespace.idFromName(keyHash) as never);
      const response = await stub.fetch(INCREMENT_URL, {
        body: JSON.stringify({ nowEpochSeconds, windowSeconds }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const body: unknown = response.ok ? await response.json() : null;
      if (!isStoreResult(body)) {
        throw new Error(`Rate-limit Durable Object answered ${response.status}`);
      }
      return body;
    },
  };
}

export interface RateLimitDurableObjectStateLike {
  storage: {
    deleteAll: () => Promise<void>;
    get: <T = unknown>(key: string) => Promise<T | undefined>;
    put: <T>(key: string, value: T) => Promise<void>;
    setAlarm: (scheduledTime: number) => Promise<void>;
  };
}

interface StoredBucket {
  bucketStart: number;
  count: number;
  expiresAt: number;
}

/**
 * Durable Object that counts hits for one rate-limit key. Export it from your Worker entry
 * (`export { RateLimitDurableObject } from "@santi020k/edge-guard"`), bind it in `wrangler.jsonc`, and add it to a
 * `new_sqlite_classes` migration. It keeps one bucket and deletes it with an alarm once the window ends, so idle keys
 * leave no storage behind. Requests from outside the Worker cannot reach it: Durable Objects have no public URL.
 */
export class RateLimitDurableObject {
  readonly #now: () => number;
  readonly #state: RateLimitDurableObjectStateLike;

  constructor(state: RateLimitDurableObjectStateLike, _env?: unknown, options: { now?: () => number } = {}) {
    this.#state = state;
    this.#now = options.now ?? (() => Date.now());
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/increment") {
      return new Response(null, { status: 404 });
    }
    const input = (await request.json().catch(() => null)) as {
      nowEpochSeconds?: unknown;
      windowSeconds?: unknown;
    } | null;
    const windowSeconds = Number(input?.windowSeconds);
    const nowEpochSeconds = Number(input?.nowEpochSeconds);
    if (
      !Number.isSafeInteger(windowSeconds) ||
      windowSeconds < 1 ||
      windowSeconds > MAX_WINDOW_SECONDS ||
      !Number.isSafeInteger(nowEpochSeconds) ||
      nowEpochSeconds < 0
    ) {
      return Response.json({ error: "invalid_increment" }, { status: 400 });
    }

    const bucketStart = Math.floor(nowEpochSeconds / windowSeconds) * windowSeconds;
    const expiresAt = bucketStart + windowSeconds;
    const current = await this.#state.storage.get<StoredBucket>("bucket");
    const count = current?.bucketStart === bucketStart ? current.count + 1 : 1;
    await this.#state.storage.put<StoredBucket>("bucket", { bucketStart, count, expiresAt });
    if (count === 1) {
      await this.#state.storage.setAlarm(expiresAt * 1000);
    }
    return Response.json({ count, resetAtEpochSeconds: expiresAt } satisfies RateLimitStoreResult);
  }

  async alarm(): Promise<void> {
    const current = await this.#state.storage.get<StoredBucket>("bucket");
    if (current && current.expiresAt * 1000 > this.#now()) {
      await this.#state.storage.setAlarm(current.expiresAt * 1000);
      return;
    }
    await this.#state.storage.deleteAll();
  }
}

export interface RateLimitBindingLike {
  limit: (options: { key: string }) => Promise<{ success: boolean }>;
}

export interface RateLimitBindingMiddlewareOptions {
  /** A `ratelimits` binding from `wrangler.jsonc`, which sets the limit and its 10- or 60-second period. */
  binding: RateLimitBindingLike;
  hmacSecret: string;
  resolveClientKey?: (context: Context) => string;
  /** `Retry-After` sent with 429 responses. Defaults to 60, the longest period the binding supports. */
  retryAfterSeconds?: number;
  scope: string;
}

/**
 * Middleware for Cloudflare's Rate Limiting binding, which counts in memory at each Cloudflare location with no
 * storage round trip. Counts are per location, so treat limits as approximate. Keys are HMAC hashes of the client
 * identifier, scoped like the other limiters.
 */
export function createRateLimitBindingMiddleware(options: RateLimitBindingMiddlewareOptions): MiddlewareHandler {
  if (!options.hmacSecret) {
    throw new Error("Rate limit hmacSecret must not be empty");
  }
  const retryAfter = options.retryAfterSeconds ?? 60;
  if (!Number.isSafeInteger(retryAfter) || retryAfter < 1) {
    throw new RangeError("retryAfterSeconds must be a positive integer");
  }
  const resolveClientKey = options.resolveClientKey ?? extractClientIp;

  return async (context, next) => {
    const key = await hashIdentifier(options.hmacSecret, options.scope, resolveClientKey(context));
    const { success } = await options.binding.limit({ key });
    if (!success) {
      throw new EdgeError("Too many requests", {
        code: "rate_limited",
        headers: { "Retry-After": String(retryAfter) },
        status: 429,
      });
    }
    await next();
  };
}
