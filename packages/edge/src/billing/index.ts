import { EdgeError, hmacSha256Hex, timingSafeEqual } from "../core/index.js";
import type { GooglePlaySubscriptionPurchaseV2 } from "./google-play.js";

export {
  createGoogleServiceAccountTokenSource,
  type GoogleAccessTokenSource,
  type GoogleServiceAccount,
  type GoogleServiceAccountTokenSourceOptions,
} from "./google-auth.js";
export {
  createGooglePlayDeveloperApiClient,
  type GooglePlayAcknowledgeProductInput,
  type GooglePlayAcknowledgeSubscriptionInput,
  type GooglePlayDeveloperApiClient,
  type GooglePlayDeveloperApiClientOptions,
  type GooglePlayDeveloperNotification,
  type GooglePlayOneTimeProductNotification,
  type GooglePlayOneTimeProductNotificationType,
  type GooglePlayPendingRefundReviewNotification,
  type GooglePlayProductPurchase,
  type GooglePlayProductPurchaseInput,
  type GooglePlayPushMessage,
  type GooglePlayServiceAccount,
  type GooglePlaySubscriptionLineItem,
  type GooglePlaySubscriptionNotification,
  type GooglePlaySubscriptionNotificationType,
  type GooglePlaySubscriptionPurchaseV2,
  type GooglePlaySubscriptionState,
  type GooglePlayVoidedPurchaseNotification,
  type ParseGooglePlayNotificationOptions,
  parseGooglePlayNotification,
} from "./google-play.js";
export {
  createGoogleJwksCache,
  type GoogleJwksCache,
  type GoogleJwksCacheOptions,
  type GooglePubSubPushClaims,
  type GooglePubSubPushVerifyOptions,
  verifyGooglePubSubPushRequest,
} from "./google-pubsub.js";

export type BillingProvider = "apple" | "google" | "lemonsqueezy" | "paddle" | "stripe";
export type EntitlementStatus = "active" | "canceled" | "expired" | "grace" | "revoked";

export interface WebhookVerifyInput {
  now?: () => number;
  payload: string;
  secret: string;
  signatureHeader: string;
  toleranceSeconds?: number;
}

function parseKeyValueHeader(header: string, separator: "," | ";"): Map<string, string[]> {
  const entries = new Map<string, string[]>();
  for (const part of header.split(separator)) {
    const trimmed = part.trim();
    const equalsIndex = trimmed.indexOf("=");
    if (equalsIndex <= 0) continue;
    const key = trimmed.slice(0, equalsIndex).trim();
    const value = trimmed.slice(equalsIndex + 1).trim();
    const existing = entries.get(key) ?? [];
    existing.push(value);
    entries.set(key, existing);
  }
  return entries;
}

const DEFAULT_TOLERANCE_SECONDS = 300;
const TIMESTAMP_PATTERN = /^\d{1,15}$/u;

function resolveTolerance(toleranceSeconds: number | undefined): number {
  const tolerance = toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (!Number.isFinite(tolerance) || tolerance <= 0) {
    throw new RangeError("Webhook toleranceSeconds must be a positive finite number");
  }
  return tolerance;
}

function parseTimestamp(raw: string | undefined): number | null {
  return raw !== undefined && TIMESTAMP_PATTERN.test(raw) ? Number(raw) : null;
}

function assertFreshTimestamp(timestampSeconds: number, nowMs: number, toleranceSeconds: number): void {
  const nowSeconds = Math.floor(nowMs / 1000);
  if (!Number.isFinite(timestampSeconds) || Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds) {
    throw new EdgeError("Webhook timestamp outside replay window", { code: "billing_webhook_stale", status: 401 });
  }
}

/** Compares every candidate without short-circuiting so timing does not reveal which entry matched. */
function matchesAny(candidates: readonly string[], expected: string): boolean {
  let matched = false;
  for (const candidate of candidates) {
    matched = timingSafeEqual(candidate, expected) || matched;
  }
  return matched;
}

/**
 * Verifies a `Stripe-Signature` header (`t=<unix>,v1=<hex>[,v1=<hex>...]`) over `${t}.${rawBody}` with HMAC-SHA256.
 * `payload` must be the exact raw request body. Unknown schemes such as `v0` are ignored.
 */
export async function verifyStripeWebhook(input: WebhookVerifyInput): Promise<{ timestamp: number }> {
  const toleranceSeconds = resolveTolerance(input.toleranceSeconds);
  const parsed = parseKeyValueHeader(input.signatureHeader, ",");
  const timestampRaw = parsed.get("t")?.[0];
  const timestamp = parseTimestamp(timestampRaw);
  const signatures = parsed.get("v1") ?? [];
  if (timestamp === null || signatures.length === 0) {
    throw new EdgeError("Malformed Stripe-Signature header", { code: "billing_signature_malformed", status: 401 });
  }
  assertFreshTimestamp(timestamp, (input.now ?? (() => Date.now()))(), toleranceSeconds);

  const expected = await hmacSha256Hex(input.secret, `${timestampRaw}.${input.payload}`);
  if (!matchesAny(signatures, expected)) {
    throw new EdgeError("Invalid Stripe webhook signature", { code: "billing_signature_invalid", status: 401 });
  }
  return { timestamp };
}

/**
 * Verifies a Paddle Billing `Paddle-Signature` header (`ts=<unix>;h1=<hex>[;h1=<hex>...]`) over `${ts}:${rawBody}`
 * with HMAC-SHA256. `payload` must be the exact raw request body.
 */
export async function verifyPaddleWebhook(input: WebhookVerifyInput): Promise<{ timestamp: number }> {
  const toleranceSeconds = resolveTolerance(input.toleranceSeconds);
  const parsed = parseKeyValueHeader(input.signatureHeader, ";");
  const timestampRaw = parsed.get("ts")?.[0];
  const timestamp = parseTimestamp(timestampRaw);
  const signatures = parsed.get("h1") ?? [];
  if (timestamp === null || signatures.length === 0) {
    throw new EdgeError("Malformed Paddle-Signature header", { code: "billing_signature_malformed", status: 401 });
  }
  assertFreshTimestamp(timestamp, (input.now ?? (() => Date.now()))(), toleranceSeconds);

  const expected = await hmacSha256Hex(input.secret, `${timestampRaw}:${input.payload}`);
  const matched = matchesAny(signatures, expected);
  if (!matched) {
    throw new EdgeError("Invalid Paddle webhook signature", { code: "billing_signature_invalid", status: 401 });
  }
  return { timestamp };
}

/**
 * Verifies the Lemon Squeezy `X-Signature` header: hex HMAC-SHA256 of the raw body. Lemon Squeezy does not sign a
 * timestamp, so there is no replay window; deduplicate with `recordWebhookEventOnce` instead.
 */
export async function verifyLemonSqueezyWebhook(
  input: Omit<WebhookVerifyInput, "now" | "toleranceSeconds">,
): Promise<void> {
  const signature = input.signatureHeader.trim().toLowerCase();
  if (!/^[\da-f]{64}$/u.test(signature)) {
    throw new EdgeError("Malformed Lemon Squeezy X-Signature header", {
      code: "billing_signature_malformed",
      status: 401,
    });
  }
  const expected = await hmacSha256Hex(input.secret, input.payload);
  if (!timingSafeEqual(signature, expected)) {
    throw new EdgeError("Invalid Lemon Squeezy webhook signature", {
      code: "billing_signature_invalid",
      status: 401,
    });
  }
}

export interface BillingD1Like {
  prepare: (query: string) => {
    bind: (...values: unknown[]) => {
      all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>;
      first: <T = Record<string, unknown>>() => Promise<T | null>;
      run: () => Promise<{ meta?: { changes?: number } }>;
    };
  };
}

/**
 * D1 schema for the webhook event log and the entitlement ledger. Every statement is `IF NOT EXISTS`, so it is safe
 * to apply again. The ledger keeps one row per source: a subscription, purchase token or transaction family
 * (`provider` + `externalRef`) of a product. Releases before 0.4.0 used `edge_billing_entitlements`, one row per
 * product; this schema leaves that table alone.
 */
export const BILLING_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS edge_billing_webhook_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (provider, event_id)
);

CREATE TABLE IF NOT EXISTS edge_billing_entitlement_sources (
  subject_id TEXT NOT NULL,
  product_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  plan_key TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at INTEGER,
  event_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (subject_id, product_key, provider, source_ref)
);
`.trim();

export interface EntitlementRecord {
  /** Provider event time (epoch ms) of the webhook that produced this state. */
  eventAt: number;
  expiresAt: number | null;
  externalRef: string | null;
  planKey: string;
  productKey: string;
  provider: BillingProvider;
  status: EntitlementStatus;
  subjectId: string;
  updatedAt: number;
}

export interface UpsertEntitlementInput {
  /**
   * When the provider says this state took effect, in epoch milliseconds (Stripe `created * 1000`, Paddle
   * `Date.parse(occurred_at)`, Lemon Squeezy `Date.parse(data.attributes.updated_at)`, App Store `signedDate`).
   * Writes with an older `eventAt` than the stored state of the same source are ignored, so out-of-order deliveries
   * cannot roll that source back.
   */
  eventAt: number;
  /** Expiry in epoch milliseconds. Omit or pass `null` for a grant without an expiry. */
  expiresAt?: number | null;
  /**
   * The source of this state: the subscription ID, purchase token or `originalTransactionId`. Each source keeps its
   * own state, and the subject has the product while any source grants it. Omit it for a single, manual grant.
   */
  externalRef?: string | null;
  planKey: string;
  productKey: string;
  provider: BillingProvider;
  status: EntitlementStatus;
  subjectId: string;
}

export interface EntitlementLedger {
  /** Removes a recorded webhook event so the provider's next retry is processed. Returns `false` if none existed. */
  forgetWebhookEvent: (provider: BillingProvider, eventId: string) => Promise<boolean>;
  /**
   * One record per product the subject has now. When several sources grant a product, the one that lasts longest
   * (no expiry first, then the latest `expiresAt`, then the latest `eventAt`) represents it.
   */
  getActiveEntitlements: (subjectId: string) => Promise<EntitlementRecord[]>;
  /** Whether any source grants the product now. */
  hasEntitlement: (subjectId: string, productKey: string) => Promise<boolean>;
  /** Records a webhook event. Returns `false` when it was already recorded. */
  recordWebhookEventOnce: (provider: BillingProvider, eventId: string, eventType: string) => Promise<boolean>;
  /** Returns `false` when this source already holds a newer state and the write was skipped. */
  upsertEntitlement: (input: UpsertEntitlementInput) => Promise<boolean>;
}

interface EntitlementRow {
  event_at: number;
  expires_at: number | null;
  plan_key: string;
  product_key: string;
  provider: BillingProvider;
  source_ref: string;
  status: EntitlementStatus;
  subject_id: string;
  updated_at: number;
}

const ROW_COLUMNS = "subject_id, product_key, provider, source_ref, plan_key, status, expires_at, event_at, updated_at";
/** Statuses that grant access until `expires_at`. */
const GRANTING_STATUSES = "('active', 'grace')";

function assertEpochMilliseconds(value: unknown, name: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer epoch in milliseconds`);
  }
}

/** Longest-lasting first: no expiry, then the latest expiry, then the latest event. */
function lastsLonger(left: EntitlementRow, right: EntitlementRow): boolean {
  if (left.expires_at === null || right.expires_at === null) {
    return left.expires_at === null && (right.expires_at !== null || left.event_at > right.event_at);
  }
  return left.expires_at > right.expires_at || (left.expires_at === right.expires_at && left.event_at > right.event_at);
}

const mapRow = (row: EntitlementRow): EntitlementRecord => ({
  eventAt: row.event_at,
  expiresAt: row.expires_at,
  externalRef: row.source_ref === "" ? null : row.source_ref,
  planKey: row.plan_key,
  productKey: row.product_key,
  provider: row.provider,
  status: row.status,
  subjectId: row.subject_id,
  updatedAt: row.updated_at,
});

export function createEntitlementLedger(db: BillingD1Like, options: { now?: () => number } = {}): EntitlementLedger {
  const now = options.now ?? (() => Date.now());

  return {
    forgetWebhookEvent: async (provider, eventId) => {
      const result = await db
        .prepare("DELETE FROM edge_billing_webhook_events WHERE provider = ? AND event_id = ?")
        .bind(provider, eventId)
        .run();
      return Number(result.meta?.changes ?? 0) > 0;
    },
    getActiveEntitlements: async (subjectId) => {
      const result = await db
        .prepare(
          `SELECT ${ROW_COLUMNS}
           FROM edge_billing_entitlement_sources
           WHERE subject_id = ? AND status IN ${GRANTING_STATUSES} AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .bind(subjectId, now())
        .all<EntitlementRow>();
      const best = new Map<string, EntitlementRow>();
      for (const row of result.results) {
        const current = best.get(row.product_key);
        if (!current || lastsLonger(row, current)) best.set(row.product_key, row);
      }
      return [...best.values()].sort((left, right) => (left.product_key < right.product_key ? -1 : 1)).map(mapRow);
    },
    hasEntitlement: async (subjectId, productKey) => {
      const row = await db
        .prepare(
          `SELECT 1 AS granted
           FROM edge_billing_entitlement_sources
           WHERE subject_id = ? AND product_key = ? AND status IN ${GRANTING_STATUSES}
             AND (expires_at IS NULL OR expires_at > ?)
           LIMIT 1`,
        )
        .bind(subjectId, productKey, now())
        .first<{ granted: number }>();
      return row !== null;
    },
    recordWebhookEventOnce: async (provider, eventId, eventType) => {
      const result = await db
        .prepare(
          `INSERT OR IGNORE INTO edge_billing_webhook_events (provider, event_id, event_type, received_at)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(provider, eventId, eventType, now())
        .run();
      return Number(result.meta?.changes ?? 0) > 0;
    },
    upsertEntitlement: async (input) => {
      assertEpochMilliseconds(input.eventAt, "upsertEntitlement eventAt");
      if (input.expiresAt !== undefined && input.expiresAt !== null) {
        assertEpochMilliseconds(input.expiresAt, "upsertEntitlement expiresAt");
      }
      // Per source, a newer event wins. At an equal event time the write applies (so a provider retry is
      // idempotent) unless it would grant access that the stored state of the same moment denies: a refund and a
      // renewal stamped with the same second resolve to the refund, whichever arrives first.
      const result = await db
        .prepare(
          `INSERT INTO edge_billing_entitlement_sources (${ROW_COLUMNS})
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (subject_id, product_key, provider, source_ref)
           DO UPDATE SET
             plan_key = excluded.plan_key,
             status = excluded.status,
             expires_at = excluded.expires_at,
             event_at = excluded.event_at,
             updated_at = excluded.updated_at
           WHERE excluded.event_at > edge_billing_entitlement_sources.event_at
             OR (excluded.event_at = edge_billing_entitlement_sources.event_at
               AND (excluded.status NOT IN ${GRANTING_STATUSES}
                 OR edge_billing_entitlement_sources.status IN ${GRANTING_STATUSES}))`,
        )
        .bind(
          input.subjectId,
          input.productKey,
          input.provider,
          input.externalRef ?? "",
          input.planKey,
          input.status,
          input.expiresAt ?? null,
          input.eventAt,
          now(),
        )
        .run();
      return Number(result.meta?.changes ?? 0) > 0;
    },
  };
}

/**
 * The provider-derived half of an `upsertEntitlement` call. Add your own `subjectId` and `productKey`:
 * `ledger.upsertEntitlement({ ...update, productKey, subjectId })`. Override `planKey` the same way when your plan
 * keys differ from store product IDs.
 */
export interface EntitlementUpdate {
  eventAt: number;
  expiresAt: number | null;
  externalRef: string;
  planKey: string;
  provider: BillingProvider;
  status: EntitlementStatus;
}

export interface GooglePlaySubscriptionEntitlementOptions {
  /**
   * Epoch milliseconds that order this write against others for the same entitlement. Pass the notification's
   * `eventTimeMillis`, or `Date.now()` taken right after `getSubscriptionV2` when no notification triggered the read.
   */
  eventAt: number;
  /** Used to label an entitling state whose expiry has already passed as `expired`. Defaults to `Date.now`. */
  now?: () => number;
  /** The purchase token you fetched. Stored as `externalRef`; `subscriptionsv2.get` does not return it. */
  purchaseToken: string;
  /**
   * Set when the trigger was `SUBSCRIPTION_REVOKED` or a subscription `voidedPurchaseNotification`. A state without
   * access then maps to `revoked` instead of `expired`. A state that still grants access wins.
   */
  revoked?: boolean;
}

interface LatestLineItem {
  expiresAt: number | null;
  productId: string;
}

/** Picks the line item that expires last; its product ID becomes the plan key. */
function latestGoogleLineItem(subscription: GooglePlaySubscriptionPurchaseV2): LatestLineItem | undefined {
  let latest: LatestLineItem | undefined;
  for (const item of Array.isArray(subscription.lineItems) ? subscription.lineItems : []) {
    if (typeof item?.productId !== "string" || !item.productId) {
      continue;
    }
    const parsed = typeof item.expiryTime === "string" ? Date.parse(item.expiryTime) : Number.NaN;
    const expiresAt = Number.isFinite(parsed) ? parsed : null;
    if (!latest || (expiresAt !== null && (latest.expiresAt === null || expiresAt > latest.expiresAt))) {
      latest = { expiresAt, productId: item.productId };
    }
  }
  return latest;
}

function incompleteGoogleSubscription(reason: string): EdgeError {
  return new EdgeError(`Incomplete Google Play subscription: ${reason}`, {
    code: "google_play_subscription_incomplete",
    status: 502,
  });
}

/**
 * Maps a `purchases.subscriptionsv2.get` response to the ledger. Google grants access while a subscription is
 * active, canceled but not yet expired, or in its grace period, and withholds it on account hold, while paused and
 * after expiry:
 *
 * - `ACTIVE` and `CANCELED` map to `active` until the latest line item `expiryTime`. `CANCELED` only turns renewal off,
 *   so access continues until then; the ledger's `canceled` status would end it early.
 * - `IN_GRACE_PERIOD` maps to `grace`. Google extends `expiryTime` while the grace period lasts.
 * - `ON_HOLD`, `PAUSED` and `EXPIRED` map to `expired`, or to `revoked` when `options.revoked` is set. A later
 *   `SUBSCRIPTION_RECOVERED` or resume keeps the same purchase token and maps back to `active`.
 * - An entitling state whose expiry has already passed maps to `expired`.
 * - `PENDING`, `PENDING_PURCHASE_CANCELED`, `UNSPECIFIED` and unknown states return `null`: nothing was paid, so write
 *   nothing. A pending upgrade must not overwrite the entitlement the user still holds through `linkedPurchaseToken`.
 *
 * A response with `linkedPurchaseToken` replaces that older token (upgrade, downgrade, resubscribe or prepaid top-up).
 * The ledger keeps each token as its own source, so later notifications for the older token change only that token;
 * the README shows how to end it once the new token is active.
 */
export function googlePlaySubscriptionToEntitlement(
  subscription: GooglePlaySubscriptionPurchaseV2,
  options: GooglePlaySubscriptionEntitlementOptions,
): EntitlementUpdate | null {
  assertEpochMilliseconds(options.eventAt, "googlePlaySubscriptionToEntitlement eventAt");
  if (typeof options.purchaseToken !== "string" || !options.purchaseToken) {
    throw new TypeError("googlePlaySubscriptionToEntitlement requires a non-empty purchaseToken");
  }
  let status: EntitlementStatus;
  switch (subscription.subscriptionState) {
    case "SUBSCRIPTION_STATE_ACTIVE":
    case "SUBSCRIPTION_STATE_CANCELED":
      status = "active";
      break;
    case "SUBSCRIPTION_STATE_IN_GRACE_PERIOD":
      status = "grace";
      break;
    case "SUBSCRIPTION_STATE_EXPIRED":
    case "SUBSCRIPTION_STATE_ON_HOLD":
    case "SUBSCRIPTION_STATE_PAUSED":
      status = "expired";
      break;
    default:
      return null;
  }

  const item = latestGoogleLineItem(subscription);
  if (!item) {
    throw incompleteGoogleSubscription("no line item has a productId");
  }
  if (status === "active" || status === "grace") {
    if (item.expiresAt === null) {
      throw incompleteGoogleSubscription("no line item has a valid expiryTime");
    }
    if (item.expiresAt <= (options.now ?? (() => Date.now()))()) {
      status = "expired";
    }
  }
  if (options.revoked && status === "expired") {
    status = "revoked";
  }

  return {
    eventAt: options.eventAt,
    expiresAt: item.expiresAt,
    externalRef: options.purchaseToken,
    planKey: item.productId,
    provider: "google",
    status,
  };
}

/**
 * The fields `appStoreTransactionToEntitlement` reads from a decoded StoreKit transaction, such as the payload that
 * `@santi020k/edge/apple` verifies. Dates are epoch milliseconds.
 */
export interface AppStoreTransactionLike {
  expiresDate?: number;
  originalTransactionId: string;
  productId: string;
  revocationDate?: number;
  /** When Apple signed the payload. Becomes `eventAt`, so it is required at run time. */
  signedDate?: number;
}

/**
 * Maps a StoreKit transaction to the ledger: `revoked` when it has a `revocationDate` (refund or Family Sharing
 * removal), `expired` when `expiresDate` has passed, otherwise `active` until `expiresDate` (or with no expiry for
 * non-consumables). `eventAt` is `signedDate`, `externalRef` is `originalTransactionId` (stable across renewals) and
 * `planKey` is `productId`. Throws `RangeError` when `signedDate` is missing or any supplied date is invalid.
 */
export function appStoreTransactionToEntitlement(
  transaction: AppStoreTransactionLike,
  options: { now?: () => number } = {},
): EntitlementUpdate {
  assertEpochMilliseconds(transaction.signedDate, "appStoreTransactionToEntitlement signedDate");
  if (transaction.expiresDate !== undefined) {
    assertEpochMilliseconds(transaction.expiresDate, "appStoreTransactionToEntitlement expiresDate");
  }
  if (transaction.revocationDate !== undefined) {
    assertEpochMilliseconds(transaction.revocationDate, "appStoreTransactionToEntitlement revocationDate");
  }
  if (!transaction.originalTransactionId || !transaction.productId) {
    throw new TypeError("appStoreTransactionToEntitlement requires originalTransactionId and productId");
  }
  const expiresAt = transaction.expiresDate ?? null;
  let status: EntitlementStatus = "active";
  if (transaction.revocationDate !== undefined) {
    status = "revoked";
  } else if (expiresAt !== null && expiresAt <= (options.now ?? (() => Date.now()))()) {
    status = "expired";
  }
  return {
    eventAt: transaction.signedDate,
    expiresAt,
    externalRef: transaction.originalTransactionId,
    planKey: transaction.productId,
    provider: "apple",
    status,
  };
}
