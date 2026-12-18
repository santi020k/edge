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

export interface PruneExpiredRateLimitsOptions {
  /** Maximum rows deleted per call, so one run stays well inside D1 query limits. Defaults to 1000. */
  batchSize?: number;
  now?: () => number;
  tableName?: string;
}

/**
 * Deletes expired rate-limit buckets (oldest first, at most `batchSize` rows) and returns how many were removed.
 * The D1 store never deletes rows on the request path, so call this from a scheduled (cron) handler; when it returns
 * `batchSize`, more expired rows remain for the next run.
 */
export async function pruneExpiredRateLimits(
  db: RateLimitD1Like,
  options: PruneExpiredRateLimitsOptions = {},
): Promise<number> {
  const tableName = options.tableName ?? "edge_rate_limits";
  if (!VALID_TABLE_NAME.test(tableName)) {
    throw new Error(`Invalid rate-limit table name: ${tableName}`);
  }
  const batchSize = options.batchSize ?? 1000;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new RangeError("pruneExpiredRateLimits batchSize must be a positive integer");
  }
  const nowEpochSeconds = Math.floor((options.now ?? (() => Date.now()))() / 1000);
  const result = await db
    .prepare(
      `DELETE FROM ${tableName}
       WHERE rowid IN (
         SELECT rowid FROM ${tableName} WHERE expires_at <= ? ORDER BY expires_at LIMIT ?
       )`,
    )
    .bind(nowEpochSeconds, batchSize)
    .run();
  const changes = (result as { meta?: { changes?: number } } | null)?.meta?.changes;
  return Number(changes ?? 0);
}

/** Single-isolate store for tests and local development. Counters are not shared across Workers isolates. */
export function createMemoryRateLimitStore(): RateLimitStore {
  const buckets = new Map<string, { count: number; expiresAt: number }>();
  return {
    increment: (keyHash, windowSeconds, nowEpochSeconds) => {
      const bucketStart = Math.floor(nowEpochSeconds / windowSeconds) * windowSeconds;
      const expiresAt = bucketStart + windowSeconds;
      for (const [bucketKey, bucket] of buckets) {
        if (bucket.expiresAt <= nowEpochSeconds) {
          buckets.delete(bucketKey);
        }
      }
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

/**
 * Returns the Cloudflare-provided `CF-Connecting-IP`, or `"anonymous"` when absent (all such callers share one
 * bucket). `X-Forwarded-For` is deliberately ignored because clients can set it freely to evade limits; supply
 * `resolveClientKey` if you run behind a different trusted proxy.
 */
export function extractClientIp(context: Context): string {
  const cfIp = context.req.header("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  return "anonymous";
}

export function createRateLimitMiddleware(options: RateLimitMiddlewareOptions): MiddlewareHandler {
  if (
    !Number.isSafeInteger(options.limit) ||
    !Number.isSafeInteger(options.windowSeconds) ||
    options.limit < 1 ||
    options.windowSeconds < 1
  ) {
    throw new RangeError("Rate limit and windowSeconds must be positive integers");
  }
  if (!options.hmacSecret) {
    throw new Error("Rate limit hmacSecret must not be empty");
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
