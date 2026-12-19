import { randomToken } from "./crypto.js";

/** Additive and idempotent: one row per lease name, removed when its holder releases it. */
export const LEASE_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS edge_leases (
  name TEXT PRIMARY KEY NOT NULL,
  holder TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
`.trim();

export interface LeaseD1Like {
  prepare: (query: string) => {
    bind: (...values: unknown[]) => {
      first: <T = Record<string, unknown>>() => Promise<T | null>;
    };
  };
}

export interface AcquireLeaseOptions {
  /** What the lease guards, such as `cron:daily-overdue` or `release`. */
  name: string;
  now?: () => number;
  /** How long the lease lasts if its holder never releases it, for example because the Worker was stopped. */
  ttlSeconds: number;
}

export interface Lease {
  /** Unix time in milliseconds when the lease lapses unless it is renewed. */
  readonly expiresAt: number;
  readonly holder: string;
  readonly name: string;
  /** Gives the lease up. Resolves `false` when it had already lapsed and someone else may hold it. */
  release: () => Promise<boolean>;
  /** Extends a lease that is still held. Resolves `false` when it has lapsed; stop the work then. */
  renew: (ttlSeconds?: number) => Promise<boolean>;
}

const MAX_NAME_LENGTH = 200;

function requireTtl(ttlSeconds: number): void {
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1) {
    throw new RangeError("Lease ttlSeconds must be a positive integer");
  }
}

/**
 * Takes a named lease in D1, or resolves `null` while someone else holds it. One atomic statement claims a free or
 * lapsed lease, so two Workers can never both hold it. Use it to keep a cron job from overlapping with itself or to
 * pause jobs during a release. Apply `LEASE_MIGRATION_SQL` first.
 */
export async function acquireLease(db: LeaseD1Like, options: AcquireLeaseOptions): Promise<Lease | null> {
  if (typeof options.name !== "string" || options.name.length === 0 || options.name.length > MAX_NAME_LENGTH) {
    throw new TypeError(`Lease names must be 1-${MAX_NAME_LENGTH} characters`);
  }
  requireTtl(options.ttlSeconds);
  const now = options.now ?? (() => Date.now());
  const { name } = options;
  const holder = randomToken(16);
  const takenAt = now();
  let expiresAt = takenAt + options.ttlSeconds * 1000;

  const row = await db
    .prepare(
      `INSERT INTO edge_leases (name, holder, expires_at) VALUES (?, ?, ?)
ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
WHERE edge_leases.expires_at <= ?
RETURNING holder`,
    )
    .bind(name, holder, expiresAt, takenAt)
    .first<{ holder: string }>();
  if (row?.holder !== holder) {
    return null;
  }

  return {
    get expiresAt() {
      return expiresAt;
    },
    holder,
    name,
    release: async () => {
      const released = await db
        .prepare("DELETE FROM edge_leases WHERE name = ? AND holder = ? RETURNING name")
        .bind(name, holder)
        .first();
      return released !== null;
    },
    renew: async (ttlSeconds = options.ttlSeconds) => {
      requireTtl(ttlSeconds);
      const renewedAt = now();
      const nextExpiry = renewedAt + ttlSeconds * 1000;
      const renewed = await db
        .prepare(
          "UPDATE edge_leases SET expires_at = ? WHERE name = ? AND holder = ? AND expires_at > ? RETURNING name",
        )
        .bind(nextExpiry, name, holder, renewedAt)
        .first();
      if (renewed === null) {
        return false;
      }
      expiresAt = nextExpiry;
      return true;
    },
  };
}

export type WithLeaseResult<T> = { acquired: false } | { acquired: true; value: T };

/**
 * Runs `task` while holding the lease and releases it afterwards, even when `task` throws. Resolves
 * `{ acquired: false }` without running `task` while someone else holds the lease. A failed release is ignored: the
 * lease lapses after `ttlSeconds` anyway, and the task's own result or error matters more.
 */
export async function withLease<T>(
  db: LeaseD1Like,
  options: AcquireLeaseOptions,
  task: (lease: Lease) => Promise<T> | T,
): Promise<WithLeaseResult<T>> {
  const lease = await acquireLease(db, options);
  if (!lease) {
    return { acquired: false };
  }
  try {
    return { acquired: true, value: await task(lease) };
  } finally {
    await lease.release().catch(() => false);
  }
}
