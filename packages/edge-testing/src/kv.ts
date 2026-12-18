export interface KvPutOptionsLike {
  /** Absolute expiry in epoch seconds. */
  expiration?: number;
  /** Relative expiry in seconds. Cloudflare KV requires at least 60. */
  expirationTtl?: number;
  metadata?: unknown;
}

export interface KvNamespaceLike {
  delete: (key: string) => Promise<void>;
  get: (key: string) => Promise<string | null>;
  list: (options?: { cursor?: string; limit?: number; prefix?: string }) => Promise<{
    cursor?: string;
    keys: { expiration?: number; metadata?: unknown; name: string }[];
    list_complete: boolean;
  }>;
  put: (key: string, value: string, options?: KvPutOptionsLike) => Promise<void>;
}

export interface MockKvNamespace extends KvNamespaceLike {
  /** Live keys and values, for assertions. Expired entries are left out. */
  dump: () => Record<string, string>;
}

const MIN_EXPIRATION_TTL_SECONDS = 60;

/**
 * In-memory KV namespace with Cloudflare's validation: keys of 1-512 bytes, `expirationTtl` of at least 60 seconds,
 * absolute `expiration` at least 60 seconds in the future, and expiry evaluated against `now` (pass a test clock).
 * Unlike real KV it is strongly consistent, so tests cannot reproduce cross-location propagation delays.
 */
export function createMockKvNamespace(options: { now?: () => number } = {}): MockKvNamespace {
  const now = options.now ?? (() => Date.now());
  const entries = new Map<string, { expiresAt?: number; metadata?: unknown; value: string }>();

  const assertKey = (key: string) => {
    const length = new TextEncoder().encode(key).byteLength;
    if (length === 0 || length > 512) {
      throw new TypeError("KV keys must be 1-512 bytes");
    }
  };
  const live = (key: string) => {
    const entry = entries.get(key);
    if (entry?.expiresAt !== undefined && entry.expiresAt <= now() / 1000) {
      entries.delete(key);
      return;
    }
    return entry;
  };

  return {
    delete: (key) => {
      assertKey(key);
      entries.delete(key);
      return Promise.resolve();
    },
    dump: () => {
      const output: Record<string, string> = {};
      for (const key of [...entries.keys()].sort()) {
        const entry = live(key);
        if (entry) {
          output[key] = entry.value;
        }
      }
      return output;
    },
    get: (key) => {
      assertKey(key);
      return Promise.resolve(live(key)?.value ?? null);
    },
    list: (listOptions = {}) => {
      const prefix = listOptions.prefix ?? "";
      const limit = Math.min(listOptions.limit ?? 1000, 1000);
      const start = Number(listOptions.cursor ?? 0);
      const names = [...entries.keys()].filter((key) => key.startsWith(prefix) && live(key)).sort();
      const page = names.slice(start, start + limit);
      const next = start + page.length;
      return Promise.resolve({
        ...(next < names.length ? { cursor: String(next) } : {}),
        keys: page.map((name) => {
          const entry = entries.get(name);
          return {
            name,
            ...(entry?.expiresAt === undefined ? {} : { expiration: entry.expiresAt }),
            ...(entry?.metadata === undefined ? {} : { metadata: entry.metadata }),
          };
        }),
        list_complete: next >= names.length,
      });
    },
    put: (key, value, putOptions = {}) => {
      assertKey(key);
      const nowSeconds = Math.floor(now() / 1000);
      let expiresAt: number | undefined;
      if (putOptions.expirationTtl !== undefined) {
        if (putOptions.expirationTtl < MIN_EXPIRATION_TTL_SECONDS) {
          return Promise.reject(new RangeError("KV expirationTtl must be at least 60 seconds"));
        }
        expiresAt = nowSeconds + putOptions.expirationTtl;
      } else if (putOptions.expiration !== undefined) {
        if (putOptions.expiration < nowSeconds + MIN_EXPIRATION_TTL_SECONDS) {
          return Promise.reject(new RangeError("KV expiration must be at least 60 seconds in the future"));
        }
        expiresAt = putOptions.expiration;
      }
      entries.set(key, {
        value,
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(putOptions.metadata === undefined ? {} : { metadata: structuredClone(putOptions.metadata) }),
      });
      return Promise.resolve();
    },
  };
}
