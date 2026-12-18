import { base64UrlEncode, EdgeError } from "@santi020k/edge-core";

// ---------------------------------------------------------------------------------------------------------------------
// Real-time developer notifications
// ---------------------------------------------------------------------------------------------------------------------

/** `SubscriptionNotification.notificationType` names, from Google's Real-time developer notifications reference. */
export type GooglePlaySubscriptionNotificationType =
  | "SUBSCRIPTION_CANCELED"
  | "SUBSCRIPTION_CANCELLATION_SCHEDULED"
  | "SUBSCRIPTION_DEFERRED"
  | "SUBSCRIPTION_EXPIRED"
  | "SUBSCRIPTION_IN_GRACE_PERIOD"
  | "SUBSCRIPTION_ITEMS_CHANGED"
  | "SUBSCRIPTION_ON_HOLD"
  | "SUBSCRIPTION_PAUSED"
  | "SUBSCRIPTION_PAUSE_SCHEDULE_CHANGED"
  | "SUBSCRIPTION_PENDING_PURCHASE_CANCELED"
  | "SUBSCRIPTION_PLAN_TRANSITION_UPDATED"
  | "SUBSCRIPTION_PRICE_CHANGE_CONFIRMED"
  | "SUBSCRIPTION_PRICE_CHANGE_UPDATED"
  | "SUBSCRIPTION_PRICE_STEP_UP_CONSENT_UPDATED"
  | "SUBSCRIPTION_PURCHASED"
  | "SUBSCRIPTION_RECOVERED"
  | "SUBSCRIPTION_RENEWED"
  | "SUBSCRIPTION_RESTARTED"
  | "SUBSCRIPTION_REVOKED";

/** `OneTimeProductNotification.notificationType` names. */
export type GooglePlayOneTimeProductNotificationType =
  | "ONE_TIME_PRODUCT_CANCELED"
  | "ONE_TIME_PRODUCT_PURCHASED"
  | "ONE_TIME_PRODUCT_REWARDED";

const SUBSCRIPTION_NOTIFICATION_TYPES: ReadonlyMap<number, GooglePlaySubscriptionNotificationType> = new Map([
  [1, "SUBSCRIPTION_RECOVERED"],
  [2, "SUBSCRIPTION_RENEWED"],
  [3, "SUBSCRIPTION_CANCELED"],
  [4, "SUBSCRIPTION_PURCHASED"],
  [5, "SUBSCRIPTION_ON_HOLD"],
  [6, "SUBSCRIPTION_IN_GRACE_PERIOD"],
  [7, "SUBSCRIPTION_RESTARTED"],
  // Deprecated by Google in favor of SUBSCRIPTION_PRICE_CHANGE_UPDATED; kept so old deliveries still parse.
  [8, "SUBSCRIPTION_PRICE_CHANGE_CONFIRMED"],
  [9, "SUBSCRIPTION_DEFERRED"],
  [10, "SUBSCRIPTION_PAUSED"],
  [11, "SUBSCRIPTION_PAUSE_SCHEDULE_CHANGED"],
  [12, "SUBSCRIPTION_REVOKED"],
  [13, "SUBSCRIPTION_EXPIRED"],
  [17, "SUBSCRIPTION_ITEMS_CHANGED"],
  [18, "SUBSCRIPTION_CANCELLATION_SCHEDULED"],
  [19, "SUBSCRIPTION_PRICE_CHANGE_UPDATED"],
  [20, "SUBSCRIPTION_PENDING_PURCHASE_CANCELED"],
  [21, "SUBSCRIPTION_PLAN_TRANSITION_UPDATED"],
  [22, "SUBSCRIPTION_PRICE_STEP_UP_CONSENT_UPDATED"],
]);

const ONE_TIME_PRODUCT_NOTIFICATION_TYPES: ReadonlyMap<number, GooglePlayOneTimeProductNotificationType> = new Map([
  [1, "ONE_TIME_PRODUCT_PURCHASED"],
  [2, "ONE_TIME_PRODUCT_CANCELED"],
  [3, "ONE_TIME_PRODUCT_REWARDED"],
]);

const VOIDED_PRODUCT_TYPES: ReadonlyMap<number, GooglePlayVoidedPurchaseNotification["productTypeName"]> = new Map([
  [1, "PRODUCT_TYPE_SUBSCRIPTION"],
  [2, "PRODUCT_TYPE_ONE_TIME"],
]);

const VOIDED_REFUND_TYPES: ReadonlyMap<number, GooglePlayVoidedPurchaseNotification["refundTypeName"]> = new Map([
  [1, "REFUND_TYPE_FULL_REFUND"],
  [2, "REFUND_TYPE_QUANTITY_BASED_PARTIAL_REFUND"],
]);

export interface GooglePlaySubscriptionNotification {
  /** Google's integer code, kept so codes added after this release stay visible. */
  notificationType: number;
  /** The named `notificationType`, or `"UNKNOWN"` for a code this release does not know. */
  notificationTypeName: GooglePlaySubscriptionNotificationType | "UNKNOWN";
  purchaseToken: string;
  version?: string;
}

export interface GooglePlayOneTimeProductNotification {
  notificationType: number;
  notificationTypeName: GooglePlayOneTimeProductNotificationType | "UNKNOWN";
  purchaseToken: string;
  /** The one-time product ID. */
  sku: string;
  version?: string;
}

export interface GooglePlayVoidedPurchaseNotification {
  orderId?: string;
  productType: number;
  productTypeName: "PRODUCT_TYPE_ONE_TIME" | "PRODUCT_TYPE_SUBSCRIPTION" | "UNKNOWN";
  purchaseToken: string;
  refundType?: number;
  refundTypeName?: "REFUND_TYPE_FULL_REFUND" | "REFUND_TYPE_QUANTITY_BASED_PARTIAL_REFUND" | "UNKNOWN";
}

export interface GooglePlayPendingRefundReviewNotification {
  obfuscatedAccountId?: string;
  obfuscatedProfileId?: string;
  orderId: string;
  /** Answer it with the Play Developer API `orders.reviewRefund` method. */
  pendingRefundToken: string;
  refundReason?: number;
  version?: string;
}

interface GooglePlayNotificationBase {
  /** When the event happened, in epoch milliseconds (Google sends it as a string; it is parsed here). */
  eventTimeMillis: number;
  packageName: string;
  version: string;
}

/**
 * A decoded `DeveloperNotification`. `kind` says which payload is present; `"unknown"` means Google sent a payload
 * this release does not know yet, which you should acknowledge (answer 2xx) so Pub/Sub stops redelivering it.
 */
export type GooglePlayDeveloperNotification = GooglePlayNotificationBase &
  (
    | { kind: "oneTimeProduct"; oneTimeProductNotification: GooglePlayOneTimeProductNotification }
    | { kind: "pendingRefundReview"; pendingRefundReviewNotification: GooglePlayPendingRefundReviewNotification }
    | { kind: "subscription"; subscriptionNotification: GooglePlaySubscriptionNotification }
    | { kind: "test"; testNotification: { version?: string } }
    | { kind: "unknown" }
    | { kind: "voidedPurchase"; voidedPurchaseNotification: GooglePlayVoidedPurchaseNotification }
  );

/** A decoded Pub/Sub push delivery of a Google Play real-time developer notification. */
export interface GooglePlayPushMessage {
  /** Pub/Sub message attributes, such as `is_test_purchase` when a license-test topic is configured. */
  attributes: Readonly<Record<string, string>>;
  /** Unique per Pub/Sub message; deduplicate with `recordWebhookEventOnce("google", messageId, …)`. */
  messageId: string;
  notification: GooglePlayDeveloperNotification;
  /** RFC 3339 time Pub/Sub accepted the message, when the envelope carries it. */
  publishTime?: string;
  /** The Pub/Sub subscription that delivered the message. */
  subscription: string;
}

export interface ParseGooglePlayNotificationOptions {
  /** Your app's package name; notifications for any other package are rejected. */
  expectedPackageName: string;
}

type JsonObject = Record<string, unknown>;

function malformedNotification(reason: string, cause?: unknown): EdgeError {
  return new EdgeError(`Malformed Google Play notification: ${reason}`, {
    cause,
    code: "google_play_notification_malformed",
    status: 400,
  });
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const STANDARD_BASE64_PATTERN = /^(?:[\d+/A-Za-z]{4})*(?:[\d+/A-Za-z]{2}==|[\d+/A-Za-z]{3}=)?$/u;

/** Decodes padded standard base64 (RFC 4648 §4). Rejects base64url characters, whitespace and missing padding. */
function decodeStandardBase64(input: string): Uint8Array<ArrayBuffer> | null {
  if (!STANDARD_BASE64_PATTERN.test(input)) {
    return null;
  }
  const binary = atob(input);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

function readString(source: JsonObject, field: string, label: string): string {
  const value = source[field];
  if (typeof value !== "string" || !value) {
    throw malformedNotification(`${label}.${field} must be a non-empty string`);
  }
  return value;
}

function readOptionalString(source: JsonObject, field: string, label: string): string | undefined {
  const value = source[field];
  if (value === undefined) {
    return;
  }
  if (typeof value !== "string") {
    throw malformedNotification(`${label}.${field} must be a string`);
  }
  return value;
}

function readCode(source: JsonObject, field: string, label: string): number {
  const value = source[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw malformedNotification(`${label}.${field} must be a non-negative integer`);
  }
  return value;
}

function readOptionalCode(source: JsonObject, field: string, label: string): number | undefined {
  return source[field] === undefined ? undefined : readCode(source, field, label);
}

function readEventTime(source: JsonObject): number {
  const value = source.eventTimeMillis;
  // Google sends a JSON string (int64); accept a plain number too.
  const parsed = typeof value === "string" && /^\d{1,16}$/u.test(value) ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed < 0) {
    throw malformedNotification("eventTimeMillis must be a non-negative integer in milliseconds");
  }
  return parsed;
}

function readPayload(source: JsonObject, field: string): JsonObject {
  const value = source[field];
  if (!isJsonObject(value)) {
    throw malformedNotification(`${field} must be an object`);
  }
  return value;
}

function withVersion<T extends object>(value: T, version: string | undefined): T & { version?: string } {
  return version === undefined ? value : { ...value, version };
}

const PAYLOAD_FIELDS = [
  "oneTimeProductNotification",
  "pendingRefundReviewNotification",
  "subscriptionNotification",
  "testNotification",
  "voidedPurchaseNotification",
] as const;

function decodeDeveloperNotification(source: JsonObject): GooglePlayDeveloperNotification {
  const base: GooglePlayNotificationBase = {
    eventTimeMillis: readEventTime(source),
    packageName: readString(source, "packageName", "notification"),
    version: readString(source, "version", "notification"),
  };
  const present = PAYLOAD_FIELDS.filter((field) => source[field] !== undefined && source[field] !== null);
  if (present.length > 1) {
    throw malformedNotification("notification payloads are mutually exclusive");
  }

  switch (present[0]) {
    case "subscriptionNotification": {
      const payload = readPayload(source, "subscriptionNotification");
      const notificationType = readCode(payload, "notificationType", "subscriptionNotification");
      return {
        ...base,
        kind: "subscription",
        subscriptionNotification: withVersion(
          {
            notificationType,
            notificationTypeName: SUBSCRIPTION_NOTIFICATION_TYPES.get(notificationType) ?? "UNKNOWN",
            purchaseToken: readString(payload, "purchaseToken", "subscriptionNotification"),
          },
          readOptionalString(payload, "version", "subscriptionNotification"),
        ),
      };
    }
    case "oneTimeProductNotification": {
      const payload = readPayload(source, "oneTimeProductNotification");
      const notificationType = readCode(payload, "notificationType", "oneTimeProductNotification");
      return {
        ...base,
        kind: "oneTimeProduct",
        oneTimeProductNotification: withVersion(
          {
            notificationType,
            notificationTypeName: ONE_TIME_PRODUCT_NOTIFICATION_TYPES.get(notificationType) ?? "UNKNOWN",
            purchaseToken: readString(payload, "purchaseToken", "oneTimeProductNotification"),
            sku: readString(payload, "sku", "oneTimeProductNotification"),
          },
          readOptionalString(payload, "version", "oneTimeProductNotification"),
        ),
      };
    }
    case "voidedPurchaseNotification": {
      const payload = readPayload(source, "voidedPurchaseNotification");
      const productType = readCode(payload, "productType", "voidedPurchaseNotification");
      const refundType = readOptionalCode(payload, "refundType", "voidedPurchaseNotification");
      const orderId = readOptionalString(payload, "orderId", "voidedPurchaseNotification");
      return {
        ...base,
        kind: "voidedPurchase",
        voidedPurchaseNotification: {
          ...(orderId === undefined ? {} : { orderId }),
          productType,
          productTypeName: VOIDED_PRODUCT_TYPES.get(productType) ?? "UNKNOWN",
          purchaseToken: readString(payload, "purchaseToken", "voidedPurchaseNotification"),
          ...(refundType === undefined
            ? {}
            : { refundType, refundTypeName: VOIDED_REFUND_TYPES.get(refundType) ?? "UNKNOWN" }),
        },
      };
    }
    case "pendingRefundReviewNotification": {
      const payload = readPayload(source, "pendingRefundReviewNotification");
      const label = "pendingRefundReviewNotification";
      const obfuscatedAccountId = readOptionalString(payload, "obfuscatedAccountId", label);
      const obfuscatedProfileId = readOptionalString(payload, "obfuscatedProfileId", label);
      const refundReason = readOptionalCode(payload, "refundReason", label);
      return {
        ...base,
        kind: "pendingRefundReview",
        pendingRefundReviewNotification: withVersion(
          {
            ...(obfuscatedAccountId === undefined ? {} : { obfuscatedAccountId }),
            ...(obfuscatedProfileId === undefined ? {} : { obfuscatedProfileId }),
            orderId: readString(payload, "orderId", label),
            pendingRefundToken: readString(payload, "pendingRefundToken", label),
            ...(refundReason === undefined ? {} : { refundReason }),
          },
          readOptionalString(payload, "version", label),
        ),
      };
    }
    case "testNotification": {
      const payload = readPayload(source, "testNotification");
      return {
        ...base,
        kind: "test",
        testNotification: withVersion({}, readOptionalString(payload, "version", "testNotification")),
      };
    }
    default:
      return { ...base, kind: "unknown" };
  }
}

function readAttributes(message: JsonObject): Record<string, string> {
  const raw = message.attributes;
  if (raw === undefined || raw === null) {
    return {};
  }
  if (!isJsonObject(raw)) {
    throw malformedNotification("message.attributes must be an object");
  }
  const attributes: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      throw malformedNotification("message.attributes values must be strings");
    }
    attributes[name] = value;
  }
  return attributes;
}

/**
 * Decodes a Pub/Sub push envelope (`{ message: { data, messageId, publishTime, attributes }, subscription }`) that
 * carries a Google Play real-time developer notification, and checks its package name. `body` is the parsed JSON
 * body or its raw text. Malformed input throws `EdgeError` 400 `google_play_notification_malformed`; another
 * package throws 400 `google_play_package_mismatch`. Authenticate the request first with
 * `verifyGooglePubSubPushRequest`: this function does not.
 */
export function parseGooglePlayNotification(
  body: unknown,
  options: ParseGooglePlayNotificationOptions,
): GooglePlayPushMessage {
  if (!options.expectedPackageName) {
    throw new TypeError("parseGooglePlayNotification requires a non-empty expectedPackageName");
  }
  let envelope = body;
  if (typeof body === "string") {
    try {
      envelope = JSON.parse(body);
    } catch (error) {
      throw malformedNotification("body is not JSON", error);
    }
  }
  if (!isJsonObject(envelope)) {
    throw malformedNotification("body must be a Pub/Sub push envelope");
  }
  const subscription = readString(envelope, "subscription", "envelope");
  const message = readPayload(envelope, "message");
  const messageId = readString(message, "messageId", "message");
  const publishTime = readOptionalString(message, "publishTime", "message");
  const attributes = readAttributes(message);
  const bytes = decodeStandardBase64(readString(message, "data", "message"));
  if (!bytes) {
    throw malformedNotification("message.data must be padded standard base64");
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(strictUtf8.decode(bytes));
  } catch (error) {
    throw malformedNotification("message.data is not UTF-8 JSON", error);
  }
  if (!isJsonObject(decoded)) {
    throw malformedNotification("message.data must hold a DeveloperNotification object");
  }
  const notification = decodeDeveloperNotification(decoded);
  if (notification.packageName !== options.expectedPackageName) {
    throw new EdgeError("Google Play notification is for another package", {
      code: "google_play_package_mismatch",
      status: 400,
    });
  }

  return {
    attributes,
    messageId,
    notification,
    ...(publishTime === undefined ? {} : { publishTime }),
    subscription,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Google Play Developer API
// ---------------------------------------------------------------------------------------------------------------------

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const ANDROID_PUBLISHER_SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const ANDROID_PUBLISHER_BASE_URL = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications";
const JWT_BEARER_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:jwt-bearer";
/** Google rejects assertions that live longer than one hour. */
const ASSERTION_LIFETIME_SECONDS = 3600;
/** Access tokens are refreshed this long before Google says they expire. */
const ACCESS_TOKEN_REFRESH_MARGIN_SECONDS = 60;
const MAX_PATH_SEGMENT_LENGTH = 4096;
const SAFE_GOOGLE_IDENTIFIER = /^[A-Za-z][\w.-]{0,63}$/u;

/** `purchases.subscriptionsv2` `SubscriptionState` values. */
export type GooglePlaySubscriptionState =
  | "SUBSCRIPTION_STATE_ACTIVE"
  | "SUBSCRIPTION_STATE_CANCELED"
  | "SUBSCRIPTION_STATE_EXPIRED"
  | "SUBSCRIPTION_STATE_IN_GRACE_PERIOD"
  | "SUBSCRIPTION_STATE_ON_HOLD"
  | "SUBSCRIPTION_STATE_PAUSED"
  | "SUBSCRIPTION_STATE_PENDING"
  | "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED"
  | "SUBSCRIPTION_STATE_UNSPECIFIED";

export interface GooglePlaySubscriptionLineItem {
  autoRenewingPlan?: { autoRenewEnabled?: boolean };
  /** RFC 3339 time access ends unless the item renews. */
  expiryTime?: string;
  latestSuccessfulOrderId?: string;
  offerDetails?: { basePlanId?: string; offerId?: string; offerTags?: string[] };
  prepaidPlan?: { allowExtendAfterTime?: string };
  productId?: string;
}

/**
 * The fields of a `purchases.subscriptionsv2.get` response that this package reads or documents. Google adds fields
 * over time; every field is optional because the response is not validated beyond being a JSON object.
 */
export interface GooglePlaySubscriptionPurchaseV2 {
  acknowledgementState?: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED" | "ACKNOWLEDGEMENT_STATE_PENDING";
  externalAccountIdentifiers?: {
    externalAccountId?: string;
    obfuscatedExternalAccountId?: string;
    obfuscatedExternalProfileId?: string;
  };
  kind?: string;
  lineItems?: GooglePlaySubscriptionLineItem[];
  /** The older purchase token this purchase replaces (upgrade, downgrade, resubscribe or prepaid top-up). */
  linkedPurchaseToken?: string;
  regionCode?: string;
  startTime?: string;
  subscriptionState?: GooglePlaySubscriptionState;
  /** Present (as an empty object) for license-test purchases. */
  testPurchase?: Record<string, never>;
}

/** The fields of a `purchases.products.get` response. Every field is optional for the same reason. */
export interface GooglePlayProductPurchase {
  /** 0 = not acknowledged yet, 1 = acknowledged. */
  acknowledgementState?: number;
  /** 0 = not consumed yet, 1 = consumed. */
  consumptionState?: number;
  developerPayload?: string;
  kind?: string;
  obfuscatedExternalAccountId?: string;
  obfuscatedExternalProfileId?: string;
  orderId?: string;
  productId?: string;
  /** 0 = purchased, 1 = canceled, 2 = pending. */
  purchaseState?: number;
  /** Epoch milliseconds as an int64 string. */
  purchaseTimeMillis?: string;
  purchaseToken?: string;
  /** Set only outside the standard flow: 0 = test, 1 = promo, 2 = rewarded. */
  purchaseType?: number;
  quantity?: number;
  refundableQuantity?: number;
  regionCode?: string;
}

export interface GooglePlayServiceAccount {
  /** `client_email` from the service account JSON key. */
  clientEmail: string;
  /** `private_key` from the service account JSON key: a PKCS#8 PEM. Escaped `\n` sequences are accepted. */
  privateKeyPem: string;
  /** `private_key_id` from the JSON key; sent as the assertion's `kid` when set. */
  privateKeyId?: string;
}

export interface GooglePlayDeveloperApiClientOptions {
  fetcher?: typeof globalThis.fetch;
  now?: () => number;
  /** Your app's package name, for example `com.example.app`. */
  packageName: string;
  serviceAccount: GooglePlayServiceAccount;
}

export interface GooglePlayAcknowledgeSubscriptionInput {
  developerPayload?: string;
  purchaseToken: string;
  /** The subscription product ID, for example `premium`. */
  subscriptionId: string;
}

export interface GooglePlayProductPurchaseInput {
  productId: string;
  purchaseToken: string;
}

export interface GooglePlayAcknowledgeProductInput extends GooglePlayProductPurchaseInput {
  developerPayload?: string;
}

export interface GooglePlayDeveloperApiClient {
  /** `purchases.products.acknowledge`. Google refunds one-time purchases that stay unacknowledged for three days. */
  acknowledgeProduct: (input: GooglePlayAcknowledgeProductInput) => Promise<void>;
  /** `purchases.subscriptions.acknowledge`. Google refunds subscriptions that stay unacknowledged for three days. */
  acknowledgeSubscription: (input: GooglePlayAcknowledgeSubscriptionInput) => Promise<void>;
  /** `purchases.products.get`: the purchase and consumption state of a one-time product. */
  getProductPurchase: (input: GooglePlayProductPurchaseInput) => Promise<GooglePlayProductPurchase>;
  /** `purchases.subscriptionsv2.get`: the current state of a subscription purchase, Google's source of truth. */
  getSubscriptionV2: (purchaseToken: string) => Promise<GooglePlaySubscriptionPurchaseV2>;
}

function playUnavailable(message: string, cause?: unknown): EdgeError {
  return new EdgeError(message, { cause, code: "google_play_unavailable", status: 503 });
}

function authFailed(details?: Record<string, unknown>): EdgeError {
  return new EdgeError("Google Play service account authorization failed", {
    code: "google_play_auth_failed",
    ...(details ? { details } : {}),
    status: 502,
  });
}

function invalidServiceAccount(reason: string, cause?: unknown): EdgeError {
  return new EdgeError(`Invalid Google Play service account: ${reason}`, {
    cause,
    code: "google_play_service_account_invalid",
    status: 500,
  });
}

/** Only short identifier-like strings from Google error bodies are kept, so nothing request-specific leaks. */
function safeIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_GOOGLE_IDENTIFIER.test(value) ? value : undefined;
}

function pkcs8PemToDer(pem: string): Uint8Array<ArrayBuffer> {
  const normalized = pem.replace(/\\n/gu, "\n").trim();
  if (normalized.includes("BEGIN RSA PRIVATE KEY")) {
    throw invalidServiceAccount("privateKeyPem must be PKCS#8 (BEGIN PRIVATE KEY), not PKCS#1");
  }
  const match = /^-----BEGIN PRIVATE KEY-----([\s\w+/=]+)-----END PRIVATE KEY-----$/u.exec(normalized);
  const der = match?.[1] === undefined ? null : decodeStandardBase64(match[1].replace(/\s+/gu, ""));
  if (!der || der.length === 0) {
    throw invalidServiceAccount("privateKeyPem is not a PKCS#8 PEM private key");
  }
  return der;
}

function requirePathSegment(value: unknown, name: string): string {
  if (typeof value !== "string" || !value || value.length > MAX_PATH_SEGMENT_LENGTH) {
    throw new EdgeError(`Google Play ${name} must be a non-empty string`, {
      code: "google_play_invalid_argument",
      status: 400,
    });
  }
  return encodeURIComponent(value);
}

async function readGoogleError(response: Response): Promise<{ reason?: string; status?: string }> {
  try {
    const body: unknown = await response.json();
    const error = isJsonObject(body) && isJsonObject(body.error) ? body.error : undefined;
    const firstDetail = Array.isArray(error?.errors) && isJsonObject(error.errors[0]) ? error.errors[0] : undefined;
    const status = safeIdentifier(error?.status);
    const reason = safeIdentifier(firstDetail?.reason);
    return { ...(reason ? { reason } : {}), ...(status ? { status } : {}) };
  } catch {
    return {};
  }
}

async function toPlayApiError(response: Response): Promise<EdgeError> {
  const google = await readGoogleError(response);
  const details: Record<string, unknown> = {
    upstreamStatus: response.status,
    ...(google.status ? { googleStatus: google.status } : {}),
    ...(google.reason ? { googleReason: google.reason } : {}),
  };
  const { status } = response;
  if (status === 400) {
    return new EdgeError("Google Play rejected the request", { code: "google_play_invalid_request", details, status });
  }
  if (status === 404 || status === 410) {
    return new EdgeError("Google Play purchase not found", {
      code: "google_play_purchase_not_found",
      details,
      status: 404,
    });
  }
  if (status === 401 || status === 403) {
    return new EdgeError("Google Play denied the service account", {
      code: "google_play_permission_denied",
      details,
      status: 502,
    });
  }
  if (status === 429) {
    const retryAfter = response.headers.get("Retry-After")?.trim() ?? "";
    return new EdgeError("Google Play rate limit reached", {
      code: "google_play_rate_limited",
      details,
      ...(/^\d{1,6}$/u.test(retryAfter) ? { headers: { "Retry-After": retryAfter } } : {}),
      status: 503,
    });
  }
  if (status >= 500) {
    return new EdgeError("Google Play is unavailable", { code: "google_play_unavailable", details, status: 503 });
  }
  return new EdgeError("Unexpected Google Play response", { code: "google_play_api_error", details, status: 502 });
}

/**
 * A minimal Google Play Developer API client for Workers. It signs an RS256 service-account assertion, exchanges it
 * for an access token (OAuth 2.0 JWT bearer grant), caches the token until shortly before it expires, and shares one
 * refresh between concurrent calls. Errors are `EdgeError`s with stable `google_play_*` codes; the access token, the
 * assertion and the private key never appear in errors.
 */
export function createGooglePlayDeveloperApiClient(
  options: GooglePlayDeveloperApiClientOptions,
): GooglePlayDeveloperApiClient {
  const { serviceAccount } = options;
  if (!options.packageName || !serviceAccount?.clientEmail || !serviceAccount.privateKeyPem) {
    throw new TypeError(
      "createGooglePlayDeveloperApiClient requires packageName, serviceAccount.clientEmail and privateKeyPem",
    );
  }
  const fetcher = options.fetcher ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const applicationUrl = `${ANDROID_PUBLISHER_BASE_URL}/${encodeURIComponent(options.packageName)}`;

  let signingKey: Promise<CryptoKey> | undefined;
  let cachedToken: { accessToken: string; refreshAt: number } | undefined;
  let refreshing: Promise<string> | undefined;

  const getSigningKey = (): Promise<CryptoKey> => {
    if (!signingKey) {
      const pending = (async () => {
        const der = pkcs8PemToDer(serviceAccount.privateKeyPem);
        try {
          return await crypto.subtle.importKey("pkcs8", der, { hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" }, false, [
            "sign",
          ]);
        } catch (error) {
          throw invalidServiceAccount("privateKeyPem is not an RSA private key", error);
        }
      })();
      signingKey = pending;
      pending.catch(() => {
        if (signingKey === pending) {
          signingKey = undefined;
        }
      });
    }
    return signingKey;
  };

  const createAssertion = async (issuedAtSeconds: number): Promise<string> => {
    const header = base64UrlEncode(
      JSON.stringify({
        alg: "RS256",
        ...(serviceAccount.privateKeyId ? { kid: serviceAccount.privateKeyId } : {}),
        typ: "JWT",
      }),
    );
    const claims = base64UrlEncode(
      JSON.stringify({
        aud: GOOGLE_TOKEN_URL,
        exp: issuedAtSeconds + ASSERTION_LIFETIME_SECONDS,
        iat: issuedAtSeconds,
        iss: serviceAccount.clientEmail,
        scope: ANDROID_PUBLISHER_SCOPE,
      }),
    );
    const signingInput = `${header}.${claims}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      await getSigningKey(),
      new TextEncoder().encode(signingInput),
    );
    return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
  };

  const exchangeAssertion = async (): Promise<string> => {
    const issuedAt = now();
    const form = new URLSearchParams();
    form.set("grant_type", JWT_BEARER_GRANT_TYPE);
    form.set("assertion", await createAssertion(Math.floor(issuedAt / 1000)));
    let response: Response;
    try {
      response = await fetcher(GOOGLE_TOKEN_URL, {
        body: form.toString(),
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
    } catch (error) {
      throw playUnavailable("Google OAuth token endpoint is unreachable", error);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      if (response.status >= 500 || response.status === 429) {
        throw playUnavailable("Google OAuth token endpoint is unavailable");
      }
      const oauthError = isJsonObject(body) ? safeIdentifier(body.error) : undefined;
      throw authFailed({ upstreamStatus: response.status, ...(oauthError ? { oauthError } : {}) });
    }
    const accessToken = isJsonObject(body) ? body.access_token : undefined;
    const expiresIn = isJsonObject(body) ? body.expires_in : undefined;
    const tokenType = isJsonObject(body) ? body.token_type : undefined;
    if (
      typeof accessToken !== "string" ||
      !accessToken ||
      typeof expiresIn !== "number" ||
      !Number.isFinite(expiresIn) ||
      expiresIn <= 0 ||
      (tokenType !== undefined && (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer"))
    ) {
      throw authFailed({ upstreamStatus: response.status });
    }
    cachedToken = {
      accessToken,
      refreshAt: issuedAt + Math.max(0, expiresIn - ACCESS_TOKEN_REFRESH_MARGIN_SECONDS) * 1000,
    };
    return accessToken;
  };

  const getAccessToken = (): Promise<string> => {
    if (cachedToken && now() < cachedToken.refreshAt) {
      return Promise.resolve(cachedToken.accessToken);
    }
    refreshing ??= exchangeAssertion().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  };

  const forgetAccessToken = (accessToken: string): void => {
    if (cachedToken?.accessToken === accessToken) {
      cachedToken = undefined;
    }
  };

  const send = async (url: string, accessToken: string, body: string | undefined): Promise<Response> => {
    try {
      return await fetcher(url, {
        ...(body === undefined ? {} : { body }),
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        method: body === undefined ? "GET" : "POST",
      });
    } catch (error) {
      throw playUnavailable("Google Play Developer API is unreachable", error);
    }
  };

  /** Sends a request; a 401 drops the cached token and retries once with a fresh one (revoked or rotated tokens). */
  const request = async (path: string, body?: JsonObject): Promise<Response> => {
    const url = `${applicationUrl}/${path}`;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const firstToken = await getAccessToken();
    let response = await send(url, firstToken, payload);
    if (response.status === 401) {
      await response.body?.cancel();
      forgetAccessToken(firstToken);
      response = await send(url, await getAccessToken(), payload);
    }
    if (!response.ok) {
      throw await toPlayApiError(response);
    }
    return response;
  };

  /** Paths are built inside the async call so argument errors reject instead of throwing synchronously. */
  const getJson = async <T>(buildPath: () => string): Promise<T> => {
    const response = await request(buildPath());
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new EdgeError("Google Play returned invalid JSON", {
        cause: error,
        code: "google_play_invalid_response",
        status: 502,
      });
    }
    if (!isJsonObject(body)) {
      throw new EdgeError("Google Play returned an unexpected body", {
        code: "google_play_invalid_response",
        status: 502,
      });
    }
    return body as T;
  };

  const acknowledge = async (buildPath: () => string, developerPayload: string | undefined): Promise<void> => {
    const path = buildPath();
    if (developerPayload !== undefined && typeof developerPayload !== "string") {
      throw new EdgeError("Google Play developerPayload must be a string", {
        code: "google_play_invalid_argument",
        status: 400,
      });
    }
    const response = await request(path, developerPayload === undefined ? {} : { developerPayload });
    await response.body?.cancel();
  };

  const productPath = (input: GooglePlayProductPurchaseInput): string =>
    `purchases/products/${requirePathSegment(input.productId, "productId")}/tokens/${requirePathSegment(input.purchaseToken, "purchaseToken")}`;

  return {
    acknowledgeProduct: (input) => acknowledge(() => `${productPath(input)}:acknowledge`, input.developerPayload),
    acknowledgeSubscription: (input) =>
      acknowledge(
        () =>
          `purchases/subscriptions/${requirePathSegment(input.subscriptionId, "subscriptionId")}/tokens/${requirePathSegment(input.purchaseToken, "purchaseToken")}:acknowledge`,
        input.developerPayload,
      ),
    getProductPurchase: (input) => getJson<GooglePlayProductPurchase>(() => productPath(input)),
    getSubscriptionV2: (purchaseToken) =>
      getJson<GooglePlaySubscriptionPurchaseV2>(
        () => `purchases/subscriptionsv2/tokens/${requirePathSegment(purchaseToken, "purchaseToken")}`,
      ),
  };
}
