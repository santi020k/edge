import { EdgeError } from "@santi020k/edge-core";
import { requireJws, type VerifyAppleSignedJwsOptions, verifyAppleSignedJws } from "./jws.js";
import {
  type AppStoreEnvironment,
  type AppStoreRenewalInfoPayload,
  type AppStoreTransactionPayload,
  bundleMismatch,
  environmentMismatch,
  incompletePayload,
  isAppStoreEnvironment,
  verifyAppStoreSignedRenewalInfo,
  verifyTransaction,
} from "./storekit.js";

export interface VerifyAppStoreServerNotificationOptions extends Omit<VerifyAppleSignedJwsOptions, "jws"> {
  /**
   * Your app's Apple ID. When set, a `Production` notification must carry it; Apple omits `appAppleId` in `Sandbox`,
   * so it is only compared there when present.
   */
  expectedAppAppleId?: number;
  expectedBundleId: string;
  expectedEnvironment?: AppStoreEnvironment;
  /** The `signedPayload` field of the JSON body Apple posts to your notification URL. */
  signedPayload: string;
}

/** A verified App Store Server Notifications V2 `responseBodyV2DecodedPayload`. */
export interface AppStoreServerNotification {
  appAppleId?: number;
  bundleId: string;
  environment: AppStoreEnvironment;
  /** `SUBSCRIBED`, `DID_RENEW`, `EXPIRED`, `REFUND`, `TEST`, and so on. Apple adds new types over time. */
  notificationType: string;
  /** Unique per notification and repeated on Apple's retries: deduplicate on it. */
  notificationUUID: string;
  /** The whole signature-verified payload. Nested JWS fields in it are the raw, unverified strings. */
  payload: Readonly<Record<string, unknown>>;
  /** Verified `data.signedRenewalInfo`, present for auto-renewable subscriptions. */
  renewalInfo?: AppStoreRenewalInfoPayload;
  signedDate: number;
  /** `data.status`: `1` active, `2` expired, `3` billing retry, `4` grace period, `5` revoked. */
  status?: number;
  subtype?: string;
  /** Verified `data.signedTransactionInfo`, including expired and refunded transactions (see `revocationDate`). */
  transaction?: AppStoreTransactionPayload;
}

/** Apple sends exactly one of these objects, and each one names the app the notification belongs to. */
const NOTIFICATION_BODIES = ["data", "appData", "summary", "externalPurchaseToken", "unclaimInfo"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** External purchase tokens carry no environment; like Apple's library, sandbox token IDs start with `SANDBOX`. */
function notificationEnvironment(name: (typeof NOTIFICATION_BODIES)[number], body: Record<string, unknown>): unknown {
  if (name !== "externalPurchaseToken") {
    return body.environment;
  }
  return typeof body.externalPurchaseId === "string" && body.externalPurchaseId.startsWith("SANDBOX")
    ? "Sandbox"
    : "Production";
}

/**
 * Verifies an App Store Server Notifications V2 `signedPayload`: the outer JWS chain and signature, the bundle ID (and
 * optional environment and app Apple ID) of whichever body Apple sent (`data`, `summary`, `externalPurchaseToken`,
 * `appData` or `unclaimInfo`), then the nested `signedTransactionInfo` and `signedRenewalInfo` with the same trust
 * settings. Nested transactions may be expired or refunded, since those are exactly the events notifications report.
 */
export async function verifyAppStoreServerNotification(
  options: VerifyAppStoreServerNotificationOptions,
): Promise<AppStoreServerNotification> {
  const { expectedAppAppleId, expectedBundleId, expectedEnvironment, signedPayload, ...trust } = options;
  const { payload } = await verifyAppleSignedJws<Record<string, unknown>>({ ...trust, jws: requireJws(signedPayload) });
  if (
    typeof payload.notificationType !== "string" ||
    typeof payload.notificationUUID !== "string" ||
    typeof payload.signedDate !== "number" ||
    (payload.subtype !== undefined && typeof payload.subtype !== "string")
  ) {
    throw incompletePayload("notification");
  }

  const present = NOTIFICATION_BODIES.filter((key) => isRecord(payload[key]));
  if (present.length > 1) {
    throw incompletePayload("notification");
  }
  const [name] = present;
  const body = name ? (payload[name] as Record<string, unknown>) : undefined;
  // A string check first, so an unset expectedBundleId can never match a body without a bundleId.
  if (!name || !body || typeof body.bundleId !== "string" || body.bundleId !== expectedBundleId) {
    throw bundleMismatch();
  }
  const environment = notificationEnvironment(name, body);
  if (!isAppStoreEnvironment(environment) || (body.appAppleId !== undefined && typeof body.appAppleId !== "number")) {
    throw incompletePayload("notification");
  }
  if (expectedEnvironment && environment !== expectedEnvironment) {
    throw environmentMismatch();
  }
  const appAppleId = body.appAppleId;
  if (
    expectedAppAppleId !== undefined &&
    (appAppleId === undefined ? environment === "Production" : appAppleId !== expectedAppAppleId)
  ) {
    throw new EdgeError("App Store app Apple ID mismatch", { code: "apple_app_apple_id_mismatch", status: 403 });
  }

  let transaction: AppStoreTransactionPayload | undefined;
  let renewalInfo: AppStoreRenewalInfoPayload | undefined;
  let status: number | undefined;
  if (name === "data") {
    if (typeof body.status === "number" && Number.isInteger(body.status)) {
      status = body.status;
    } else if (body.status !== undefined) {
      throw incompletePayload("notification");
    }
    // Check both shapes before verifying either, so a malformed sibling never leaves a verification running unobserved.
    const signedTransactionInfo =
      body.signedTransactionInfo === undefined ? undefined : requireJws(body.signedTransactionInfo);
    const signedRenewalInfo = body.signedRenewalInfo === undefined ? undefined : requireJws(body.signedRenewalInfo);
    // The nested payloads must belong to the same app and environment as the notification that carries them.
    [transaction, renewalInfo] = await Promise.all([
      signedTransactionInfo === undefined
        ? undefined
        : verifyTransaction(
            {
              ...trust,
              allowExpired: true,
              expectedBundleId,
              expectedEnvironment: environment,
              jws: signedTransactionInfo,
            },
            true,
          ),
      signedRenewalInfo === undefined
        ? undefined
        : verifyAppStoreSignedRenewalInfo({ ...trust, expectedEnvironment: environment, jws: signedRenewalInfo }),
    ]);
  }

  return {
    ...(typeof appAppleId === "number" ? { appAppleId } : {}),
    bundleId: expectedBundleId,
    environment,
    notificationType: payload.notificationType,
    notificationUUID: payload.notificationUUID,
    payload,
    ...(renewalInfo ? { renewalInfo } : {}),
    signedDate: payload.signedDate,
    ...(status === undefined ? {} : { status }),
    ...(typeof payload.subtype === "string" ? { subtype: payload.subtype } : {}),
    ...(transaction ? { transaction } : {}),
  };
}
