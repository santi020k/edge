import { EdgeError, hashIdentifier } from "@santi020k/edge-core";
import type { Context, MiddlewareHandler } from "hono";

export interface RateLimitD1Like {
  prepare: (query: string) => {
    bind: (...values: unknown[]) => {
      first: <T = Record<string, unknown>>() => Promise<T | null>;
      run: () => Promise<unknown>;
    };
  };
}

export interface RateLimitStoreResult {
  count: number;
  resetAtEpochSeconds: number;
}

export interface RateLimitStore {
  increment: (keyHash: string, windowSeconds: number, nowEpochSeconds: number) => Promise<RateLimitStoreResult>;
}

const VALID_TABLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/u;

export const RATE_LIMIT_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS edge_rate_limits (
  key_hash TEXT NOT NULL,
  bucket_start INTEGER NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (key_hash, bucket_start)
);
CREATE INDEX IF NOT EXISTS idx_edge_rate_limits_expires_at
  ON edge_rate_limits (expires_at);
`.trim();

export function createD1RateLimitStore(db: RateLimitD1Like, tableName = "edge_rate_limits"): RateLimitStore {
  if (!VALID_TABLE_NAME.test(tableName)) {
    throw new Error(`Invalid rate-limit table name: ${tableName}`);
  }
  return {
    increment: async (keyHash, windowSeconds, nowEpochSeconds) => {
      const bucketStart = Math.floor(nowEpochSeconds / windowSeconds) * windowSeconds;
      const expiresAt = bucketStart + windowSeconds;
      const row = await db
        .prepare(
          `INSERT INTO ${tableName} (key_hash, bucket_start, hit_count, expires_at)
           VALUES (?, ?, 1, ?)
           ON CONFLICT (key_hash, bucket_start)
           DO UPDATE SET hit_count = hit_count + 1
           RETURNING hit_count`,
        )
        .bind(keyHash, bucketStart, expiresAt)
        .first<{ hit_count: number }>();

      return {
        count: Number(row?.hit_count ?? 1),
        resetAtEpochSeconds: expiresAt,
      };
    },
  };
}

export function createMemoryRateLimitStore(): RateLimitStore {
  const buckets = new Map<string, { count: number; expiresAt: number }>();
  return {
    increment: (keyHash, windowSeconds, nowEpochSeconds) => {
      const bucketStart = Math.floor(nowEpochSeconds / windowSeconds) * windowSeconds;
      const expiresAt = bucketStart + windowSeconds;
      const compositeKey = `${keyHash}:${bucketStart}`;
      const existing = buckets.get(compositeKey);
      const nextCount = (existing?.count ?? 0) + 1;
      buckets.set(compositeKey, { count: nextCount, expiresAt });
      return Promise.resolve({ count: nextCount, resetAtEpochSeconds: expiresAt });
    },
  };
}

export interface RateLimitMiddlewareOptions {
  hmacSecret: string;
  limit: number;
  now?: () => number;
  resolveClientKey?: (context: Context) => string;
  scope: string;
  store: RateLimitStore;
  windowSeconds: number;
}

export function extractClientIp(context: Context): string {
  const cfIp = context.req.header("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  const forwarded = context.req.header("X-Forwarded-For")?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  return "anonymous";
}

export function createRateLimitMiddleware(options: RateLimitMiddlewareOptions): MiddlewareHandler {
  if (options.limit < 1 || options.windowSeconds < 1) {
    throw new RangeError("Rate limit and windowSeconds must be positive numbers");
  }
  const now = options.now ?? (() => Date.now());
  const resolveClientKey = options.resolveClientKey ?? extractClientIp;

  return async (context, next) => {
    const nowEpochSeconds = Math.floor(now() / 1000);
    const rawIdentifier = resolveClientKey(context);
    const hashedKey = await hashIdentifier(options.hmacSecret, options.scope, rawIdentifier);
    const result = await options.store.increment(hashedKey, options.windowSeconds, nowEpochSeconds);

    const remaining = Math.max(0, options.limit - result.count);
    const retryAfter = Math.max(1, result.resetAtEpochSeconds - nowEpochSeconds);

    context.header("RateLimit-Limit", String(options.limit));
    context.header("RateLimit-Remaining", String(remaining));
    context.header("RateLimit-Reset", String(retryAfter));

    if (result.count > options.limit) {
      throw new EdgeError("Too many requests", {
        code: "rate_limited",
        headers: { "Retry-After": String(retryAfter) },
        status: 429,
      });
    }

    await next();
  };
}
