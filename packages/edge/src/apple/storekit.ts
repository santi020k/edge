import { EdgeError } from "../core/index.js";
import { type VerifyAppleSignedJwsOptions, verifyAppleSignedJws } from "./jws.js";

/** The App Store server environment. Xcode StoreKit Testing data never reaches these server-side helpers. */
export type AppStoreEnvironment = "Production" | "Sandbox";

/**
 * The fields of Apple's `JWSTransactionDecodedPayload` that this package returns. Optional fields are copied only when
 * Apple sends them with the documented JSON type. Malformed expiry and revocation dates reject the transaction.
 */
export interface AppStoreTransactionPayload {
  /** The UUID your app set with `appAccountToken(_:)` at purchase time; use it to find the customer on your service. */
  appAccountToken?: string;
  bundleId: string;
  environment: AppStoreEnvironment;
  expiresDate?: number;
  /** `PURCHASED`, `FAMILY_SHARED` or `ASSIGNED`. */
  inAppOwnershipType?: string;
  isUpgraded?: boolean;
  originalPurchaseDate?: number;
  originalTransactionId: string;
  productId: string;
  purchaseDate?: number;
  quantity?: number;
  /** Present on refunded or revoked transactions; `verifyAppStoreSignedTransaction` rejects those instead. */
  revocationDate?: number;
  revocationReason?: number;
  /** When Apple signed this payload (epoch ms); a good `eventAt` for `@santi020k/edge/billing`. */
  signedDate?: number;
  subscriptionGroupIdentifier?: string;
  transactionId: string;
  /** `PURCHASE` or `RENEWAL`. */
  transactionReason?: string;
  /** `Auto-Renewable Subscription`, `Non-Consumable`, `Consumable` or `Non-Renewing Subscription`. */
  type?: string;
  webOrderLineItemId?: string;
}

/**
 * The fields of Apple's `JWSRenewalInfoDecodedPayload` that this package returns. Renewal info carries no bundle ID:
 * bind it to your app through the transaction with the same `originalTransactionId`.
 */
export interface AppStoreRenewalInfoPayload {
  appAccountToken?: string;
  appTransactionId?: string;
  /** The product that renews at the next billing period. */
  autoRenewProductId?: string;
  /** `1` when automatic renewal is on, `0` when the customer turned it off. */
  autoRenewStatus?: number;
  currency?: string;
  eligibleWinBackOfferIds?: string[];
  environment: AppStoreEnvironment;
  /** Why the subscription expired: `1` canceled, `2` billing error, `3` declined a price increase, and so on. */
  expirationIntent?: number;
  gracePeriodExpiresDate?: number;
  isInBillingRetryPeriod?: boolean;
  offerDiscountType?: string;
  offerIdentifier?: string;
  offerPeriod?: string;
  offerType?: number;
  originalTransactionId: string;
  priceIncreaseStatus?: number;
  productId: string;
  recentSubscriptionStartDate?: number;
  renewalDate?: number;
  /** The renewal price multiplied by 1000, in `currency`. */
  renewalPrice?: number;
  signedDate?: number;
}

export interface VerifyAppStoreJwsOptions extends VerifyAppleSignedJwsOptions {
  allowExpired?: boolean;
  expectedBundleId: string;
  expectedEnvironment?: AppStoreEnvironment;
}

export interface VerifyAppStoreRenewalInfoOptions extends VerifyAppleSignedJwsOptions {
  expectedEnvironment?: AppStoreEnvironment;
}

type FieldType = "boolean" | "number" | "string" | "string[]";

const TRANSACTION_FIELDS: Readonly<Record<string, FieldType>> = {
  appAccountToken: "string",
  expiresDate: "number",
  inAppOwnershipType: "string",
  isUpgraded: "boolean",
  originalPurchaseDate: "number",
  purchaseDate: "number",
  quantity: "number",
  signedDate: "number",
  subscriptionGroupIdentifier: "string",
  transactionReason: "string",
  type: "string",
  webOrderLineItemId: "string",
};

const REVOCATION_FIELDS: Readonly<Record<string, FieldType>> = {
  revocationDate: "number",
  revocationReason: "number",
};

const RENEWAL_INFO_FIELDS: Readonly<Record<string, FieldType>> = {
  appAccountToken: "string",
  appTransactionId: "string",
  autoRenewProductId: "string",
  autoRenewStatus: "number",
  currency: "string",
  eligibleWinBackOfferIds: "string[]",
  expirationIntent: "number",
  gracePeriodExpiresDate: "number",
  isInBillingRetryPeriod: "boolean",
  offerDiscountType: "string",
  offerIdentifier: "string",
  offerPeriod: "string",
  offerType: "number",
  priceIncreaseStatus: "number",
  recentSubscriptionStartDate: "number",
  renewalDate: "number",
  renewalPrice: "number",
  signedDate: "number",
};

function pickFields(source: Record<string, unknown>, fields: Readonly<Record<string, FieldType>>) {
  const picked: Record<string, unknown> = {};
  for (const [name, type] of Object.entries(fields)) {
    const value = source[name];
    const matches =
      type === "string[]"
        ? Array.isArray(value) && value.every((item) => typeof item === "string")
        : typeof value === type;
    if (matches) {
      picked[name] = value;
    }
  }
  return picked;
}

export function isAppStoreEnvironment(value: unknown): value is AppStoreEnvironment {
  return value === "Production" || value === "Sandbox";
}

export function bundleMismatch(): EdgeError {
  return new EdgeError("App Store bundle identifier mismatch", { code: "apple_bundle_mismatch", status: 403 });
}

export function environmentMismatch(): EdgeError {
  return new EdgeError("App Store environment mismatch", { code: "apple_environment_mismatch", status: 403 });
}

export function incompletePayload(what: string): EdgeError {
  return new EdgeError(`Incomplete App Store ${what} payload`, { code: "apple_jws_payload", status: 400 });
}

// Dropping a malformed expiry or revocation date in pickFields could grant access indefinitely.
function isOptionalEpochMilliseconds(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

/**
 * Shared transaction checks. `allowRevoked` is for server-side sources (notifications, App Store Server API) where a
 * refunded transaction is information to act on, not an error.
 */
export async function verifyTransaction(
  options: VerifyAppStoreJwsOptions,
  allowRevoked: boolean,
): Promise<AppStoreTransactionPayload> {
  const { payload } = await verifyAppleSignedJws<Record<string, unknown>>(options);
  if (
    typeof payload.bundleId !== "string" ||
    typeof payload.productId !== "string" ||
    typeof payload.transactionId !== "string" ||
    typeof payload.originalTransactionId !== "string" ||
    !isOptionalEpochMilliseconds(payload.expiresDate) ||
    !isOptionalEpochMilliseconds(payload.revocationDate) ||
    !isAppStoreEnvironment(payload.environment)
  ) {
    throw incompletePayload("transaction");
  }
  if (payload.bundleId !== options.expectedBundleId) {
    throw bundleMismatch();
  }
  if (options.expectedEnvironment && payload.environment !== options.expectedEnvironment) {
    throw environmentMismatch();
  }
  if (!allowRevoked && typeof payload.revocationDate === "number") {
    throw new EdgeError("App Store transaction was revoked", { code: "apple_transaction_revoked", status: 403 });
  }
  const nowMs = (options.now ?? (() => Date.now()))();
  if (!options.allowExpired && typeof payload.expiresDate === "number" && payload.expiresDate <= nowMs) {
    throw new EdgeError("App Store subscription expired", { code: "apple_transaction_expired", status: 403 });
  }

  return {
    ...pickFields(payload, TRANSACTION_FIELDS),
    ...(allowRevoked ? pickFields(payload, REVOCATION_FIELDS) : {}),
    bundleId: payload.bundleId,
    environment: payload.environment,
    originalTransactionId: payload.originalTransactionId,
    productId: payload.productId,
    transactionId: payload.transactionId,
  };
}

/**
 * Verifies a StoreKit 2 `signedTransactionInfo` JWS with `verifyAppleSignedJws` (Apple `x5c` chain by default), then
 * enforces bundle ID, optional environment, revocation, and expiry.
 */
export function verifyAppStoreSignedTransaction(
  options: VerifyAppStoreJwsOptions,
): Promise<AppStoreTransactionPayload> {
  return verifyTransaction(options, false);
}

/**
 * Verifies a `signedRenewalInfo` JWS with `verifyAppleSignedJws` and returns its renewal fields, checking the optional
 * environment. Renewal info has no bundle ID, so the bundle check happens on the matching transaction:
 * `verifyAppStoreServerNotification` and the App Store Server API client do that for you.
 */
export async function verifyAppStoreSignedRenewalInfo(
  options: VerifyAppStoreRenewalInfoOptions,
): Promise<AppStoreRenewalInfoPayload> {
  const { payload } = await verifyAppleSignedJws<Record<string, unknown>>(options);
  if (
    typeof payload.originalTransactionId !== "string" ||
    typeof payload.productId !== "string" ||
    !isAppStoreEnvironment(payload.environment)
  ) {
    throw incompletePayload("renewal info");
  }
  if (options.expectedEnvironment && payload.environment !== options.expectedEnvironment) {
    throw environmentMismatch();
  }
  return {
    ...pickFields(payload, RENEWAL_INFO_FIELDS),
    environment: payload.environment,
    originalTransactionId: payload.originalTransactionId,
    productId: payload.productId,
  };
}
