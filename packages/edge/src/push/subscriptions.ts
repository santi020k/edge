import { createSortableId } from "../core/index.js";
import { isAllowedWebPushEndpoint, type WebPushSubscriptionKeys } from "./web-push.js";

/**
 * D1 schema for push subscriptions across platforms. Additive and idempotent: every statement is `IF NOT EXISTS`.
 * One row per device target (`platform` + `target`), so a device that signs in as another user moves to that user
 * instead of notifying both.
 */
export const PUSH_SUBSCRIPTIONS_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS edge_push_subscriptions (
  id TEXT PRIMARY KEY NOT NULL,
  subject TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('apns', 'fcm', 'web')),
  target TEXT NOT NULL,
  p256dh TEXT,
  auth TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (platform, target)
);
CREATE INDEX IF NOT EXISTS edge_push_subscriptions_subject ON edge_push_subscriptions (subject);
`.trim();

export type PushPlatform = "apns" | "fcm" | "web";

export interface PushSubscriptionsD1Like {
  prepare: (query: string) => {
    bind: (...values: unknown[]) => {
      all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>;
      run: () => Promise<{ meta?: { changes?: number } }>;
    };
  };
}

export interface PushSubscriptionRecord {
  readonly createdAt: number;
  readonly id: string;
  /** Present only for `web` subscriptions that can receive encrypted payloads. */
  readonly keys?: WebPushSubscriptionKeys;
  readonly platform: PushPlatform;
  /** The application's owner of the device, such as a user or account ID. */
  readonly subject: string;
  /** Web Push endpoint URL, FCM registration token, or APNs device token. */
  readonly target: string;
  readonly updatedAt: number;
}

export interface SavePushSubscriptionInput {
  /** Overrides `DEFAULT_WEB_PUSH_HOSTS` when checking `web` endpoints. */
  allowedWebPushHosts?: readonly string[];
  keys?: WebPushSubscriptionKeys;
  platform: PushPlatform;
  subject: string;
  target: string;
}

/**
 * Any delivery result `notifySubject` understands. `sendWebPushNotification`, `sendFcmNotification`, and
 * `sendApnsNotification` from `@santi020k/edge/apple` all return a compatible shape.
 */
export type PushDeliveryOutcome =
  | { status: "delivered" }
  | {
      reason: string;
      retryAfterMs?: number;
      status: "invalid_token" | "rate_limited" | "rejected" | "retryable";
    };

export type PushSender = (subscription: PushSubscriptionRecord) => Promise<PushDeliveryOutcome>;

export interface NotifySubjectInput {
  /** Builds and sends the platform's message for one subscription. A platform with no sender is skipped. */
  senders: Partial<Record<PushPlatform, PushSender>>;
  subject: string;
}

export interface PushDeliveryReport {
  /** Subscriptions whose sender threw. The error is kept for logging; the subscription is kept. */
  readonly errors: readonly { error: unknown; subscription: PushSubscriptionRecord }[];
  /** Sends that failed without proving the target dead. Pass each outcome to `decidePushRetry` to schedule a retry. */
  readonly failed: readonly { outcome: PushDeliveryOutcome; subscription: PushSubscriptionRecord }[];
  readonly delivered: number;
  /** Subscriptions removed because the provider said the target no longer exists. */
  readonly removed: number;
  /** Subscriptions on a platform with no sender. */
  readonly skipped: number;
}

export interface PushSubscriptionStore {
  /** Every subscription of a subject, oldest first. */
  list: (subject: string) => Promise<PushSubscriptionRecord[]>;
  /**
   * Sends to every subscription of a subject at once, and removes each one the provider reports as dead
   * (`invalid_token`). Other failures are returned, never retried here.
   */
  notifySubject: (input: NotifySubjectInput) => Promise<PushDeliveryReport>;
  /** Removes one device. Resolves `true` when it existed. */
  remove: (platform: PushPlatform, target: string) => Promise<boolean>;
  /** Removes every device of a subject, for sign-out everywhere or account deletion. Resolves the count removed. */
  removeSubject: (subject: string) => Promise<number>;
  /**
   * Adds a device or refreshes it. A target already saved under another subject moves to this one. Rejects `web`
   * endpoints outside the push-service allowlist so the Worker never signs requests to arbitrary hosts.
   */
  save: (input: SavePushSubscriptionInput) => Promise<PushSubscriptionRecord>;
}

interface SubscriptionRow {
  auth: string | null;
  created_at: number;
  id: string;
  p256dh: string | null;
  platform: PushPlatform;
  subject: string;
  target: string;
  updated_at: number;
}

const PLATFORMS: ReadonlySet<string> = new Set(["apns", "fcm", "web"]);
const MAX_SUBJECT_LENGTH = 256;
const MAX_TARGET_LENGTH = 4096;
const BASE64URL_PATTERN = /^[\w-]+$/u;

function toRecord(row: SubscriptionRow): PushSubscriptionRecord {
  const base = {
    createdAt: row.created_at,
    id: row.id,
    platform: row.platform,
    subject: row.subject,
    target: row.target,
    updatedAt: row.updated_at,
  };
  return row.p256dh && row.auth ? { ...base, keys: { auth: row.auth, p256dh: row.p256dh } } : base;
}

function requireSubject(subject: string): void {
  if (typeof subject !== "string" || subject.length === 0 || subject.length > MAX_SUBJECT_LENGTH) {
    throw new TypeError(`Push subjects must be 1-${MAX_SUBJECT_LENGTH} characters`);
  }
}

function requirePlatform(platform: string): asserts platform is PushPlatform {
  if (!PLATFORMS.has(platform)) {
    throw new TypeError("Push platform must be apns, fcm, or web");
  }
}

function validateSave(input: SavePushSubscriptionInput): void {
  requireSubject(input.subject);
  requirePlatform(input.platform);
  if (typeof input.target !== "string" || input.target.length === 0 || input.target.length > MAX_TARGET_LENGTH) {
    throw new TypeError(`Push targets must be 1-${MAX_TARGET_LENGTH} characters`);
  }
  if (input.platform === "web") {
    const options = input.allowedWebPushHosts ? { allowedHosts: input.allowedWebPushHosts } : {};
    if (!isAllowedWebPushEndpoint(input.target, options)) {
      throw new TypeError("Web Push endpoint is not an allowed push service URL");
    }
  } else if (input.keys) {
    throw new TypeError("Only web subscriptions carry encryption keys");
  }
  if (input.platform === "apns" && !/^[\da-f]{32,256}$/iu.test(input.target)) {
    throw new TypeError("APNs device tokens must be 32-256 hex characters");
  }
  if (input.keys && !(BASE64URL_PATTERN.test(input.keys.p256dh) && BASE64URL_PATTERN.test(input.keys.auth))) {
    throw new TypeError("Web Push keys must be base64url strings");
  }
}

/**
 * Stores push subscriptions for Web Push, FCM, and APNs in one D1 table and fans a notification out to all of a
 * subject's devices. Apply `PUSH_SUBSCRIPTIONS_MIGRATION_SQL` in a reviewed migration first.
 */
export function createPushSubscriptionStore(
  db: PushSubscriptionsD1Like,
  options: { now?: () => number } = {},
): PushSubscriptionStore {
  const now = options.now ?? (() => Date.now());

  const list = async (subject: string): Promise<PushSubscriptionRecord[]> => {
    requireSubject(subject);
    const { results } = await db
      .prepare(
        `SELECT id, subject, platform, target, p256dh, auth, created_at, updated_at
FROM edge_push_subscriptions WHERE subject = ? ORDER BY created_at, id`,
      )
      .bind(subject)
      .all<SubscriptionRow>();
    return results.map(toRecord);
  };

  const remove = async (platform: PushPlatform, target: string): Promise<boolean> => {
    requirePlatform(platform);
    const result = await db
      .prepare("DELETE FROM edge_push_subscriptions WHERE platform = ? AND target = ?")
      .bind(platform, target)
      .run();
    return (result.meta?.changes ?? 0) > 0;
  };

  return {
    list,
    async notifySubject(input) {
      const subscriptions = await list(input.subject);
      const settled = await Promise.allSettled(
        subscriptions.map(async (subscription) => {
          const sender = input.senders[subscription.platform];
          return sender ? await sender(subscription) : undefined;
        }),
      );
      const errors: { error: unknown; subscription: PushSubscriptionRecord }[] = [];
      const failed: { outcome: PushDeliveryOutcome; subscription: PushSubscriptionRecord }[] = [];
      const dead: PushSubscriptionRecord[] = [];
      let delivered = 0;
      let skipped = 0;
      for (const [index, result] of settled.entries()) {
        const subscription = subscriptions[index] as PushSubscriptionRecord;
        if (result.status === "rejected") {
          errors.push({ error: result.reason, subscription });
        } else if (result.value === undefined) {
          skipped += 1;
        } else if (result.value.status === "delivered") {
          delivered += 1;
        } else if (result.value.status === "invalid_token") {
          dead.push(subscription);
        } else {
          failed.push({ outcome: result.value, subscription });
        }
      }
      const removals = await Promise.all(
        dead.map((subscription) => remove(subscription.platform, subscription.target)),
      );
      const removed = removals.filter(Boolean).length;
      return { delivered, errors, failed, removed, skipped };
    },
    remove,
    async removeSubject(subject) {
      requireSubject(subject);
      const result = await db.prepare("DELETE FROM edge_push_subscriptions WHERE subject = ?").bind(subject).run();
      return result.meta?.changes ?? 0;
    },
    async save(input) {
      validateSave(input);
      const at = now();
      const { results } = await db
        .prepare(
          `INSERT INTO edge_push_subscriptions (id, subject, platform, target, p256dh, auth, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (platform, target) DO UPDATE SET
  subject = excluded.subject,
  p256dh = excluded.p256dh,
  auth = excluded.auth,
  created_at = CASE WHEN edge_push_subscriptions.subject = excluded.subject
    THEN edge_push_subscriptions.created_at ELSE excluded.created_at END,
  updated_at = excluded.updated_at
RETURNING id, subject, platform, target, p256dh, auth, created_at, updated_at`,
        )
        .bind(
          createSortableId({ now: () => at, prefix: "push" }),
          input.subject,
          input.platform,
          input.target,
          input.keys?.p256dh ?? null,
          input.keys?.auth ?? null,
          at,
          at,
        )
        .all<SubscriptionRow>();
      const row = results[0];
      if (!row) {
        throw new Error("D1 returned no push subscription row");
      }
      return toRecord(row);
    },
  };
}
