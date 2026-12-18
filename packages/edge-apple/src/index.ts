import { base64UrlDecode, base64UrlDecodeString, base64UrlEncode, EdgeError } from "@santi020k/edge-core";

const encoder = new TextEncoder();

export interface AppStoreTransactionPayload {
  bundleId: string;
  environment: "Production" | "Sandbox";
  expiresDate?: number;
  originalTransactionId: string;
  productId: string;
  revocationDate?: number;
  transactionId: string;
}

export interface VerifyAppStoreJwsOptions {
  allowExpired?: boolean;
  expectedBundleId: string;
  expectedEnvironment?: "Production" | "Sandbox";
  jws: string;
  now?: () => number;
  publicKey: CryptoKey;
}

export interface DecodedJws<T> {
  header: { alg?: string; x5c?: string[] };
  payload: T;
  signature: Uint8Array;
  signingInput: string;
}

export function decodeCompactJws<T>(jws: string): DecodedJws<T> {
  const parts = jws.split(".");
  if (parts.length !== 3) {
    throw new EdgeError("Malformed compact JWS", { code: "apple_jws_malformed", status: 400 });
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = JSON.parse(base64UrlDecodeString(headerPart)) as { alg?: string; x5c?: string[] };
  const payload = JSON.parse(base64UrlDecodeString(payloadPart)) as T;
  return {
    header,
    payload,
    signature: base64UrlDecode(signaturePart),
    signingInput: `${headerPart}.${payloadPart}`,
  };
}

export async function verifyAppStoreSignedTransaction(
  options: VerifyAppStoreJwsOptions,
): Promise<AppStoreTransactionPayload> {
  const decoded = decodeCompactJws<Partial<AppStoreTransactionPayload>>(options.jws);
  if (decoded.header.alg !== "ES256") {
    throw new EdgeError("Unexpected App Store JWS algorithm", { code: "apple_jws_alg", status: 401 });
  }

  const valid = await crypto.subtle.verify(
    { hash: "SHA-256", name: "ECDSA" },
    options.publicKey,
    new Uint8Array(decoded.signature),
    encoder.encode(decoded.signingInput),
  );
  if (!valid) {
    throw new EdgeError("Invalid App Store JWS signature", { code: "apple_jws_signature", status: 401 });
  }

  const payload = decoded.payload;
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

export function createApnsTokenGenerator(options: ApnsTokenGeneratorOptions): ApnsTokenGenerator {
  const ttlSeconds = Math.min(3000, Math.max(60, options.ttlSeconds ?? 2700));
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
  const headers: Record<string, string> = {
    Authorization: `bearer ${input.token}`,
    "Content-Type": "application/json",
    "apns-priority": String(input.priority ?? 10),
    "apns-push-type": input.pushType ?? "alert",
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
