import { base64UrlDecode, base64UrlDecodeString, base64UrlEncode, EdgeError } from "@santi020k/edge-core";
import { APPLE_ROOT_CA_G3_SHA256, verifyAppleCertificateChain } from "./x509.js";

export { APPLE_ROOT_CA_G3_SHA256 } from "./x509.js";

const encoder = new TextEncoder();

export interface AppStoreTransactionPayload {
  bundleId: string;
  environment: "Production" | "Sandbox";
  expiresDate?: number;
  originalTransactionId: string;
  productId: string;
  revocationDate?: number;
  /** When Apple signed this payload (epoch ms); a good `eventAt` for `@santi020k/edge-billing`. */
  signedDate?: number;
  transactionId: string;
}

export interface VerifyAppleSignedJwsOptions {
  jws: string;
  now?: () => number;
  /**
   * SHA-256 fingerprints (hex, colons optional) of the root certificates you trust. Defaults to Apple Root CA - G3
   * (`APPLE_ROOT_CA_G3_SHA256`). Only override this for tests.
   */
  trustedRootFingerprints?: readonly string[];
  /**
   * Skips `x5c` chain validation and verifies with this ECDSA P-256 key instead. Use it only for payloads that Apple's
   * production chain does not sign, such as Xcode StoreKit Testing (signed with your local StoreKit certificate).
   */
  trustedPublicKey?: CryptoKey;
}

export interface VerifyAppStoreJwsOptions extends VerifyAppleSignedJwsOptions {
  allowExpired?: boolean;
  expectedBundleId: string;
  expectedEnvironment?: "Production" | "Sandbox";
}

export interface VerifiedAppleJws<T> {
  header: { alg: "ES256"; x5c?: string[] };
  /** Signature-verified, but its shape is not validated: check every field you read. */
  payload: T;
}

export interface DecodedJws<T> {
  header: { alg?: string; x5c?: string[] };
  payload: T;
  signature: Uint8Array;
  signingInput: string;
}

/** ES256 JWS signatures are the raw 64-byte `r || s` concatenation (RFC 7518 §3.4), which WebCrypto also uses. */
const ES256_SIGNATURE_LENGTH = 64;

function malformedJws(cause?: unknown): EdgeError {
  return new EdgeError("Malformed compact JWS", { cause, code: "apple_jws_malformed", status: 400 });
}

/**
 * Splits and base64url-decodes a compact JWS. Performs NO signature or certificate verification; never trust the
 * returned payload or `x5c` header without verifying it first.
 */
export function decodeCompactJws<T>(jws: string): DecodedJws<T> {
  const parts = jws.split(".");
  if (parts.length !== 3) {
    throw malformedJws();
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  let header: unknown;
  let payload: unknown;
  let signature: Uint8Array;
  try {
    header = JSON.parse(base64UrlDecodeString(headerPart));
    payload = JSON.parse(base64UrlDecodeString(payloadPart));
    signature = base64UrlDecode(signaturePart);
  } catch (error) {
    throw malformedJws(error);
  }
  if (!header || typeof header !== "object" || Array.isArray(header) || !payload || typeof payload !== "object") {
    throw malformedJws();
  }
  return {
    header: header as DecodedJws<T>["header"],
    payload: payload as T,
    signature,
    signingInput: `${headerPart}.${payloadPart}`,
  };
}

function isP256VerifyKey(key: CryptoKey): boolean {
  const algorithm = key.algorithm as EcKeyAlgorithm;
  return (
    key.type === "public" &&
    algorithm.name === "ECDSA" &&
    algorithm.namedCurve === "P-256" &&
    key.usages.includes("verify")
  );
}

/**
 * Verifies an Apple-signed compact JWS (StoreKit 2 `signedTransactionInfo` / `signedRenewalInfo`, App Store Server
 * Notifications V2 `signedPayload`) and returns its header and payload.
 *
 * By default the `x5c` chain `[leaf, intermediate, root]` is validated like Apple's App Store Server Library: the root
 * must byte-match a pinned fingerprint (Apple Root CA - G3), each certificate must be signed by the next, the
 * intermediate must be a CA carrying Apple's WWDR marker OID, the leaf must carry Apple's App Store signing marker OID,
 * and all three must be valid at the payload's `signedDate` (or now, when it has none). The ES256 signature is then
 * checked with the leaf key. OCSP revocation is not checked.
 */
export async function verifyAppleSignedJws<T extends object = Record<string, unknown>>(
  options: VerifyAppleSignedJwsOptions,
): Promise<VerifiedAppleJws<T>> {
  if (options.trustedPublicKey && !isP256VerifyKey(options.trustedPublicKey)) {
    throw new Error("trustedPublicKey must be an ECDSA P-256 public key with the verify usage");
  }
  const decoded = decodeCompactJws<T>(options.jws);
  if (decoded.header.alg !== "ES256") {
    throw new EdgeError("Unexpected App Store JWS algorithm", { code: "apple_jws_alg", status: 401 });
  }
  if (decoded.signature.length !== ES256_SIGNATURE_LENGTH) {
    throw new EdgeError("Invalid App Store JWS signature", { code: "apple_jws_signature", status: 401 });
  }

  let verifyKey = options.trustedPublicKey;
  if (!verifyKey) {
    const signedDate = (decoded.payload as { signedDate?: unknown }).signedDate;
    verifyKey = await verifyAppleCertificateChain({
      effectiveAt: typeof signedDate === "number" ? signedDate : (options.now ?? (() => Date.now()))(),
      trustedRootFingerprints: options.trustedRootFingerprints ?? [APPLE_ROOT_CA_G3_SHA256],
      x5c: decoded.header.x5c,
    });
  }

  const valid = await crypto.subtle.verify(
    { hash: "SHA-256", name: "ECDSA" },
    verifyKey,
    new Uint8Array(decoded.signature),
    encoder.encode(decoded.signingInput),
  );
  if (!valid) {
    throw new EdgeError("Invalid App Store JWS signature", { code: "apple_jws_signature", status: 401 });
  }
  return { header: decoded.header as VerifiedAppleJws<T>["header"], payload: decoded.payload };
}

/**
 * Verifies a StoreKit 2 `signedTransactionInfo` JWS with `verifyAppleSignedJws` (Apple `x5c` chain by default), then
 * enforces bundle ID, optional environment, revocation, and expiry.
 */
export async function verifyAppStoreSignedTransaction(
  options: VerifyAppStoreJwsOptions,
): Promise<AppStoreTransactionPayload> {
  const { payload } = await verifyAppleSignedJws<Partial<AppStoreTransactionPayload>>(options);
  if (
    typeof payload.bundleId !== "string" ||
    typeof payload.productId !== "string" ||
    typeof payload.transactionId !== "string" ||
    typeof payload.originalTransactionId !== "string" ||
    (payload.environment !== "Production" && payload.environment !== "Sandbox")
  ) {
    throw new EdgeError("Incomplete App Store transaction payload", { code: "apple_jws_payload", status: 400 });
  }
  if (payload.bundleId !== options.expectedBundleId) {
    throw new EdgeError("App Store bundle identifier mismatch", { code: "apple_bundle_mismatch", status: 403 });
  }
  if (options.expectedEnvironment && payload.environment !== options.expectedEnvironment) {
    throw new EdgeError("App Store environment mismatch", { code: "apple_environment_mismatch", status: 403 });
  }
  if (typeof payload.revocationDate === "number") {
    throw new EdgeError("App Store transaction was revoked", { code: "apple_transaction_revoked", status: 403 });
  }
  const nowMs = (options.now ?? (() => Date.now()))();
  if (!options.allowExpired && typeof payload.expiresDate === "number" && payload.expiresDate <= nowMs) {
    throw new EdgeError("App Store subscription expired", { code: "apple_transaction_expired", status: 403 });
  }

  return {
    bundleId: payload.bundleId,
    environment: payload.environment,
    ...(typeof payload.expiresDate === "number" ? { expiresDate: payload.expiresDate } : {}),
    originalTransactionId: payload.originalTransactionId,
    productId: payload.productId,
    ...(typeof payload.signedDate === "number" ? { signedDate: payload.signedDate } : {}),
    transactionId: payload.transactionId,
  };
}

function pemToDer(pem: string): Uint8Array {
  const clean = pem
    .replace(/-----BEGIN [A-Z ]+-----/gu, "")
    .replace(/-----END [A-Z ]+-----/gu, "")
    .replace(/\s+/gu, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export interface ApnsTokenGeneratorOptions {
  keyId: string;
  now?: () => number;
  privateKeyPem: string;
  teamId: string;
  ttlSeconds?: number;
}

export interface ApnsTokenGenerator {
  getToken: () => Promise<string>;
}

/**
 * APNs rejects provider tokens older than one hour and answers `TooManyProviderTokenUpdates` when tokens are
 * refreshed more often than every 20 minutes, so the cache lifetime is clamped to [1200, 3000] seconds.
 */
const APNS_MIN_TOKEN_TTL_SECONDS = 1200;
const APNS_MAX_TOKEN_TTL_SECONDS = 3000;

export function createApnsTokenGenerator(options: ApnsTokenGeneratorOptions): ApnsTokenGenerator {
  const ttlSeconds = Math.min(
    APNS_MAX_TOKEN_TTL_SECONDS,
    Math.max(APNS_MIN_TOKEN_TTL_SECONDS, options.ttlSeconds ?? 2700),
  );
  const now = options.now ?? (() => Date.now());
  let cachedKey: CryptoKey | undefined;
  let cachedToken: { expiresAtSec: number; jwt: string } | undefined;

  return {
    getToken: async () => {
      const nowSeconds = Math.floor(now() / 1000);
      if (cachedToken && cachedToken.expiresAtSec > nowSeconds) {
        return cachedToken.jwt;
      }
      if (!cachedKey) {
        const der = new Uint8Array(pemToDer(options.privateKeyPem));
        cachedKey = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, [
          "sign",
        ]);
      }
      const header = base64UrlEncode(JSON.stringify({ alg: "ES256", kid: options.keyId }));
      const payload = base64UrlEncode(JSON.stringify({ iat: nowSeconds, iss: options.teamId }));
      const signature = await crypto.subtle.sign(
        { hash: "SHA-256", name: "ECDSA" },
        cachedKey,
        encoder.encode(`${header}.${payload}`),
      );
      const jwt = `${header}.${payload}.${base64UrlEncode(new Uint8Array(signature))}`;
      cachedToken = { expiresAtSec: nowSeconds + ttlSeconds, jwt };
      return jwt;
    },
  };
}

export type ApnsOutcome =
  | { apnsId?: string; status: "delivered" }
  | { reason: string; status: "invalid_token" | "rate_limited" | "rejected" | "retryable"; statusCode: number };

export interface SendApnsNotificationInput {
  collapseId?: string;
  deviceToken: string;
  expirationEpochSeconds?: number;
  fetcher?: typeof globalThis.fetch;
  payload: Record<string, unknown>;
  priority?: 5 | 10;
  pushType?: "alert" | "background" | "liveactivity";
  sandbox?: boolean;
  token: string;
  topic: string;
}

const INVALID_TOKEN_REASONS = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"]);

export async function sendApnsNotification(input: SendApnsNotificationInput): Promise<ApnsOutcome> {
  if (!/^[\da-f]{32,256}$/iu.test(input.deviceToken)) {
    throw new EdgeError("Invalid APNs device token format", { code: "apns_invalid_device_token", status: 400 });
  }
  const host = input.sandbox ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
  const fetcher = input.fetcher ?? globalThis.fetch;
  const pushType = input.pushType ?? "alert";
  // APNs requires priority 5 for background pushes; 10 is rejected.
  const priority = input.priority ?? (pushType === "background" ? 5 : 10);
  const headers: Record<string, string> = {
    Authorization: `bearer ${input.token}`,
    "Content-Type": "application/json",
    "apns-priority": String(priority),
    "apns-push-type": pushType,
    "apns-topic": input.topic,
  };
  if (input.collapseId) {
    headers["apns-collapse-id"] = input.collapseId;
  }
  if (input.expirationEpochSeconds !== undefined) {
    headers["apns-expiration"] = String(input.expirationEpochSeconds);
  }

  const response = await fetcher(`${host}/3/device/${input.deviceToken}`, {
    body: JSON.stringify(input.payload),
    headers,
    method: "POST",
  });

  if (response.status === 200) {
    const apnsId = response.headers.get("apns-id") ?? undefined;
    return { ...(apnsId ? { apnsId } : {}), status: "delivered" };
  }

  let reason = "Unknown";
  try {
    const errorBody = (await response.json()) as { reason?: string };
    if (errorBody.reason) reason = errorBody.reason;
  } catch {
    // Keep default reason when APNs returns an empty body.
  }

  if (response.status === 410 || INVALID_TOKEN_REASONS.has(reason)) {
    return { reason, status: "invalid_token", statusCode: response.status };
  }
  if (response.status === 429) {
    return { reason, status: "rate_limited", statusCode: response.status };
  }
  if (response.status >= 500) {
    return { reason, status: "retryable", statusCode: response.status };
  }
  return { reason, status: "rejected", statusCode: response.status };
}
