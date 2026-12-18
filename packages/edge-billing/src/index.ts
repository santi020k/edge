import { EdgeError, hmacSha256Hex, timingSafeEqual } from "@santi020k/edge-core";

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

export const BILLING_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS edge_billing_webhook_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (provider, event_id)
);

CREATE TABLE IF NOT EXISTS edge_billing_entitlements (
  subject_id TEXT NOT NULL,
  product_key TEXT NOT NULL,
  plan_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  external_ref TEXT,
  expires_at INTEGER,
  event_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (subject_id, product_key)
);

CREATE INDEX IF NOT EXISTS idx_edge_billing_entitlements_subject
  ON edge_billing_entitlements (subject_id, status);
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
   * Writes with an older `eventAt` than the stored row are ignored, so out-of-order deliveries cannot roll state back.
   */
  eventAt: number;
  expiresAt?: number | null;
  externalRef?: string | null;
  planKey: string;
  productKey: string;
  provider: BillingProvider;
  status: EntitlementStatus;
  subjectId: string;
}

export interface EntitlementLedger {
  getActiveEntitlements: (subjectId: string) => Promise<EntitlementRecord[]>;
  hasEntitlement: (subjectId: string, productKey: string) => Promise<boolean>;
  recordWebhookEventOnce: (provider: BillingProvider, eventId: string, eventType: string) => Promise<boolean>;
  /** Returns `false` when a newer event already set this entitlement and the write was skipped. */
  upsertEntitlement: (input: UpsertEntitlementInput) => Promise<boolean>;
}

interface EntitlementRow {
  event_at: number;
  expires_at: number | null;
  external_ref: string | null;
  plan_key: string;
  product_key: string;
  provider: BillingProvider;
  status: EntitlementStatus;
  subject_id: string;
  updated_at: number;
}

export function createEntitlementLedger(db: BillingD1Like, options: { now?: () => number } = {}): EntitlementLedger {
  const now = options.now ?? (() => Date.now());

  const isRowActive = (row: EntitlementRow, nowMs: number): boolean => {
    if (row.status !== "active" && row.status !== "grace") {
      return false;
    }
    if (row.expires_at !== null && row.expires_at <= nowMs) {
      return false;
    }
    return true;
  };

  const mapRow = (row: EntitlementRow): EntitlementRecord => ({
    eventAt: row.event_at,
    expiresAt: row.expires_at,
    externalRef: row.external_ref,
    planKey: row.plan_key,
    productKey: row.product_key,
    provider: row.provider,
    status: row.status,
    subjectId: row.subject_id,
    updatedAt: row.updated_at,
  });

  return {
    getActiveEntitlements: async (subjectId) => {
      const result = await db
        .prepare(
          `SELECT subject_id, product_key, plan_key, provider, status, external_ref, expires_at, event_at, updated_at
           FROM edge_billing_entitlements
           WHERE subject_id = ?`,
        )
        .bind(subjectId)
        .all<EntitlementRow>();
      const nowMs = now();
      return result.results.filter((row) => isRowActive(row, nowMs)).map(mapRow);
    },
    hasEntitlement: async (subjectId, productKey) => {
      const row = await db
        .prepare(
          `SELECT subject_id, product_key, plan_key, provider, status, external_ref, expires_at, event_at, updated_at
           FROM edge_billing_entitlements
           WHERE subject_id = ? AND product_key = ?`,
        )
        .bind(subjectId, productKey)
        .first<EntitlementRow>();
      return row ? isRowActive(row, now()) : false;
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
      if (!Number.isSafeInteger(input.eventAt) || input.eventAt < 0) {
        throw new RangeError("upsertEntitlement eventAt must be a non-negative integer epoch in milliseconds");
      }
      // Equal timestamps still apply (last delivery wins), so a provider retry of the same event is idempotent.
      const result = await db
        .prepare(
          `INSERT INTO edge_billing_entitlements
             (subject_id, product_key, plan_key, provider, status, external_ref, expires_at, event_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (subject_id, product_key)
           DO UPDATE SET
             plan_key = excluded.plan_key,
             provider = excluded.provider,
             status = excluded.status,
             external_ref = excluded.external_ref,
             expires_at = excluded.expires_at,
             event_at = excluded.event_at,
             updated_at = excluded.updated_at
           WHERE excluded.event_at >= edge_billing_entitlements.event_at`,
        )
        .bind(
          input.subjectId,
          input.productKey,
          input.planKey,
          input.provider,
          input.status,
          input.externalRef ?? null,
          input.expiresAt ?? null,
          input.eventAt,
          now(),
        )
        .run();
      return Number(result.meta?.changes ?? 0) > 0;
    },
  };
}
