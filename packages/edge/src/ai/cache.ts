import { sha256Hex } from "../core/index.js";

/**
 * D1 schema for `createAiCache`. Additive and idempotent. Rows past `expires_at` are never returned and can be deleted
 * by a cron job at any time.
 */
export const AI_CACHE_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS edge_ai_cache (
  cache_key TEXT PRIMARY KEY NOT NULL,
  output TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS edge_ai_cache_expires_at ON edge_ai_cache (expires_at);
`.trim();

export interface AiCacheD1Like {
  prepare: (query: string) => {
    bind: (...values: unknown[]) => {
      first: <T = Record<string, unknown>>() => Promise<T | null>;
      run: () => Promise<unknown>;
    };
  };
}

/**
 * Hashes everything that decides a model's output (the model ID, the instructions, and the input) into one key.
 * Change any part, such as a prompt edit, and the key changes, so stale output is never reused.
 */
export async function aiCacheKey(namespace: string, parts: readonly unknown[]): Promise<string> {
  if (!/^[\w.:-]{1,64}$/u.test(namespace)) {
    throw new TypeError("AI cache namespaces must be 1-64 letters, digits, or . _ : -");
  }
  return `${namespace}:${await sha256Hex(JSON.stringify(parts))}`;
}

export interface AiCacheSetOptions {
  /** How long the output stays usable. Defaults to no expiry. */
  ttlSeconds?: number;
}

export interface AiCache {
  get: (key: string) => Promise<string | null>;
  /**
   * Resolves the cached output for the key, or calls `produce` and stores what it resolves. A `null` result, such as a
   * failed model call, is returned but not stored, so the next call tries again.
   */
  getOrCreate: (
    key: string,
    produce: () => Promise<string | null>,
    options?: AiCacheSetOptions,
  ) => Promise<string | null>;
  set: (key: string, output: string, options?: AiCacheSetOptions) => Promise<void>;
}

/** A D1-backed cache for model output. Apply `AI_CACHE_MIGRATION_SQL` first, and build keys with `aiCacheKey`. */
export function createAiCache(db: AiCacheD1Like, options: { now?: () => number } = {}): AiCache {
  const now = options.now ?? (() => Date.now());

  const get = async (key: string): Promise<string | null> => {
    const row = await db
      .prepare("SELECT output FROM edge_ai_cache WHERE cache_key = ? AND (expires_at IS NULL OR expires_at > ?)")
      .bind(key, now())
      .first<{ output: string }>();
    return row?.output ?? null;
  };

  const set = async (key: string, output: string, setOptions: AiCacheSetOptions = {}): Promise<void> => {
    const { ttlSeconds } = setOptions;
    if (ttlSeconds !== undefined && (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1)) {
      throw new RangeError("ttlSeconds must be a positive integer");
    }
    const at = now();
    await db
      .prepare(
        `INSERT INTO edge_ai_cache (cache_key, output, created_at, expires_at) VALUES (?, ?, ?, ?)
ON CONFLICT (cache_key) DO UPDATE SET output = excluded.output, created_at = excluded.created_at,
  expires_at = excluded.expires_at`,
      )
      .bind(key, output, at, ttlSeconds === undefined ? null : at + ttlSeconds * 1000)
      .run();
  };

  return {
    get,
    async getOrCreate(key, produce, setOptions) {
      const cached = await get(key);
      if (cached !== null) {
        return cached;
      }
      const output = await produce();
      if (output !== null) {
        await set(key, output, setOptions);
      }
      return output;
    },
    set,
  };
}
