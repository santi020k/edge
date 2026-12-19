import { base64UrlDecode, base64UrlEncode, EdgeError, parseRetryAfterMs } from "../core/index.js";
import type { PushOutcome } from "./retry.js";

const encoder = new TextEncoder();

/** Browser push services trusted by default. All outbound requests require HTTPS without redirects. */
export const DEFAULT_WEB_PUSH_HOSTS: readonly string[] = [
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
  "*.push.apple.com",
  "*.notify.windows.com",
];

const VAPID_PUBLIC_KEY_PATTERN = /^[\w-]{87}$/u;
const VAPID_PRIVATE_KEY_PATTERN = /^[\w-]{43}$/u;
const TOPIC_PATTERN = /^[\w-]{1,32}$/u;
const MAX_ENDPOINT_LENGTH = 2048;
/** RFC 8292 caps VAPID token expiry at 24 hours. */
const VAPID_MAX_TTL_SECONDS = 86_400;
const VAPID_MIN_TTL_SECONDS = 60;
const DEFAULT_VAPID_TTL_SECONDS = 3600;
const DEFAULT_VAPID_REFRESH_MARGIN_SECONDS = 60;
const MAX_CACHED_ORIGINS = 64;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_PUSH_TTL_SECONDS = 3600;
/**
 * RFC 8188 record size (4096) minus 86-byte aes128gcm header, 1-byte delimiter (0x02), and 16-byte GCM tag.
 * Keeping plaintext at or below 3993 bytes keeps the full encrypted body within the 4096-byte push service ceiling.
 */
export const WEB_PUSH_MAX_PLAINTEXT_BYTES = 3993;

const RECORD_SIZE = 4096;
const SALT_BYTES = 16;
const AUTH_SECRET_BYTES = 16;
const UNCOMPRESSED_P256_BYTES = 65;
const WEBPUSH_INFO_PREFIX = encoder.encode("WebPush: info\0");
const AES128GCM_INFO = encoder.encode("Content-Encoding: aes128gcm\0");
const NONCE_INFO = encoder.encode("Content-Encoding: nonce\0");

export interface AllowedWebPushEndpointOptions {
  /** Overrides `DEFAULT_WEB_PUSH_HOSTS`. Supports exact hosts and `*.suffix` wildcards. */
  allowedHosts?: readonly string[];
  /** Maximum endpoint URL length. Defaults to 2048. */
  maxLength?: number;
}

function matchesHost(hostname: string, rawPattern: string): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern || pattern === "*") {
    return false;
  }
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1);
    if (suffix.length <= 1 || suffix.includes("*")) {
      return false;
    }
    return hostname.endsWith(suffix) && hostname.length > suffix.length;
  }
  return !pattern.includes("*") && hostname === pattern;
}

/**
 * Validates that a client-supplied Web Push endpoint is an HTTPS URL pointing to a known browser push service, with
 * no embedded credentials, explicit port, or URL fragment. Call it both when storing subscriptions and before sending.
 */
export function isAllowedWebPushEndpoint(endpoint: string, options: AllowedWebPushEndpointOptions = {}): boolean {
  const maxLength = options.maxLength ?? MAX_ENDPOINT_LENGTH;
  if (
    typeof endpoint !== "string" ||
    endpoint.length === 0 ||
    endpoint.length > maxLength ||
    endpoint !== endpoint.trim()
  ) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "" || url.hash !== "") {
    return false;
  }
  const hosts = options.allowedHosts ?? DEFAULT_WEB_PUSH_HOSTS;
  const hostname = url.hostname.toLowerCase();
  return hosts.some((pattern) => matchesHost(hostname, pattern));
}

function validateVapidSubject(subject: string): string {
  const trimmed = subject.trim();
  if (!trimmed) {
    throw new TypeError("VAPID subject must be a mailto: or https: URI");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch (error) {
    throw new TypeError("VAPID subject must be a valid mailto: or https: URI", { cause: error });
  }
  if (url.protocol !== "mailto:" && url.protocol !== "https:") {
    throw new TypeError("VAPID subject must use mailto: or https:");
  }
  if (url.protocol === "https:" && (url.username !== "" || url.password !== "")) {
    throw new TypeError("VAPID https: subject must not include credentials");
  }
  return trimmed;
}

function decodeUncompressedP256PublicKey(encoded: string, label: string): Uint8Array<ArrayBuffer> {
  if (typeof encoded !== "string" || !VAPID_PUBLIC_KEY_PATTERN.test(encoded)) {
    throw new TypeError(`${label} must be an 87-character unpadded base64url P-256 public key`);
  }
  const bytes = new Uint8Array(base64UrlDecode(encoded));
  if (bytes.byteLength !== UNCOMPRESSED_P256_BYTES || bytes[0] !== 0x04) {
    throw new TypeError(`${label} must be an uncompressed 65-byte P-256 public key`);
  }
  return bytes;
}

export interface VapidTokenGeneratorOptions {
  now?: () => number;
  /** 43-character unpadded base64url VAPID P-256 private key (`d`). */
  privateKey: string;
  /** 87-character unpadded base64url uncompressed VAPID P-256 public key. */
  publicKey: string;
  /** Seconds before expiry to refresh a cached origin token. Defaults to 60. */
  refreshMarginSeconds?: number;
  /** Contact URI (`mailto:ops@example.com` or `https://example.com`) sent as the JWT `sub` claim. */
  subject: string;
  /** Token lifetime in seconds (60 to 86400). Defaults to 3600. */
  ttlSeconds?: number;
}

export interface VapidTokenGenerator {
  /** Builds or reuses the RFC 8292 `Authorization: vapid t=<jwt>, k=<publicKey>` header for an endpoint origin. */
  getAuthorizationHeader: (endpointOrOrigin: string) => Promise<string>;
  /** Validated 87-character base64url public key suitable for `PushManager.subscribe({ applicationServerKey })`. */
  readonly publicKey: string;
}

/**
 * Signs and caches RFC 8292 VAPID ES256 tokens per push-service origin. Imports the P-256 signing key once on first
 * use and never echoes the private key in errors.
 */
export function createVapidTokenGenerator(options: VapidTokenGeneratorOptions): VapidTokenGenerator {
  const publicKey = options.publicKey.trim();
  const privateKey = options.privateKey.trim();
  const publicKeyBytes = decodeUncompressedP256PublicKey(publicKey, "VAPID publicKey");
  if (!VAPID_PRIVATE_KEY_PATTERN.test(privateKey)) {
    throw new TypeError("VAPID privateKey must be a 43-character unpadded base64url P-256 private key");
  }
  const privateKeyBytes = new Uint8Array(base64UrlDecode(privateKey));
  if (privateKeyBytes.byteLength !== 32) {
    throw new TypeError("VAPID privateKey must decode to 32 bytes");
  }
  const subject = validateVapidSubject(options.subject);

  const ttlSeconds = options.ttlSeconds ?? DEFAULT_VAPID_TTL_SECONDS;
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < VAPID_MIN_TTL_SECONDS || ttlSeconds > VAPID_MAX_TTL_SECONDS) {
    throw new RangeError(
      `VAPID ttlSeconds must be an integer between ${VAPID_MIN_TTL_SECONDS} and ${VAPID_MAX_TTL_SECONDS}`,
    );
  }
  const refreshMarginSeconds = options.refreshMarginSeconds ?? DEFAULT_VAPID_REFRESH_MARGIN_SECONDS;
  if (!Number.isSafeInteger(refreshMarginSeconds) || refreshMarginSeconds < 0 || refreshMarginSeconds >= ttlSeconds) {
    throw new RangeError("VAPID refreshMarginSeconds must be a non-negative integer smaller than ttlSeconds");
  }

  const now = options.now ?? (() => Date.now());
  const x = base64UrlEncode(publicKeyBytes.subarray(1, 33));
  const y = base64UrlEncode(publicKeyBytes.subarray(33, 65));
  const encodedHeader = base64UrlEncode(JSON.stringify({ alg: "ES256", typ: "JWT" }));

  let signingKey: Promise<CryptoKey> | undefined;
  const tokenCache = new Map<string, { expiresAtSec: number; header: string }>();

  const getSigningKey = (): Promise<CryptoKey> => {
    if (!signingKey) {
      const pending = crypto.subtle.importKey(
        "jwk",
        { crv: "P-256", d: privateKey, kty: "EC", x, y },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      signingKey = pending;
      pending.catch(() => {
        if (signingKey === pending) {
          signingKey = undefined;
        }
      });
    }
    return signingKey;
  };

  return {
    getAuthorizationHeader: async (endpointOrOrigin) => {
      const origin = new URL(endpointOrOrigin).origin;
      const nowSeconds = Math.floor(now() / 1000);
      const cached = tokenCache.get(origin);
      if (cached && nowSeconds < cached.expiresAtSec - refreshMarginSeconds) {
        return cached.header;
      }
      const expiresAtSec = nowSeconds + ttlSeconds;
      const claims = base64UrlEncode(JSON.stringify({ aud: origin, exp: expiresAtSec, sub: subject }));
      const signingInput = `${encodedHeader}.${claims}`;
      const signature = await crypto.subtle.sign(
        { hash: "SHA-256", name: "ECDSA" },
        await getSigningKey(),
        new Uint8Array(encoder.encode(signingInput)),
      );
      const header = `vapid t=${signingInput}.${base64UrlEncode(new Uint8Array(signature))}, k=${publicKey}`;
      if (tokenCache.size >= MAX_CACHED_ORIGINS && !tokenCache.has(origin)) {
        const oldest = tokenCache.keys().next().value;
        if (oldest !== undefined) {
          tokenCache.delete(oldest);
        }
      }
      tokenCache.set(origin, { expiresAtSec, header });
      return header;
    },
    publicKey,
  };
}

export interface WebPushSubscriptionKeys {
  /** 16-byte authentication secret from `PushSubscription.toJSON().keys.auth` (base64url). */
  auth: string;
  /** 65-byte uncompressed P-256 public key from `PushSubscription.toJSON().keys.p256dh` (base64url). */
  p256dh: string;
}

export interface EncryptWebPushPayloadInput {
  /** Subscription `keys` from the browser's `PushSubscription`. */
  keys: WebPushSubscriptionKeys;
  /** Plaintext string (UTF-8) or raw bytes, at most `WEB_PUSH_MAX_PLAINTEXT_BYTES` (3993) bytes. */
  payload: string | Uint8Array;
  /** Optional 16-byte salt override for deterministic vector tests. */
  salt?: Uint8Array;
  /** Optional ephemeral ECDH P-256 key pair override for deterministic vector tests. */
  serverKeyPair?: CryptoKeyPair;
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/**
 * Encrypts a Web Push message payload with RFC 8291 (`aes128gcm`) using pure Web Crypto (ephemeral P-256 ECDH,
 * HKDF-SHA-256, and AES-128-GCM). Returns the complete `aes128gcm` HTTP request body (86-byte header + ciphertext).
 */
export async function encryptWebPushPayload(input: EncryptWebPushPayloadInput): Promise<Uint8Array<ArrayBuffer>> {
  const plaintext = typeof input.payload === "string" ? encoder.encode(input.payload) : input.payload;
  if (plaintext.byteLength > WEB_PUSH_MAX_PLAINTEXT_BYTES) {
    throw new EdgeError(`Web Push payload exceeds ${WEB_PUSH_MAX_PLAINTEXT_BYTES} bytes`, {
      code: "web_push_payload_too_large",
      details: { maxBytes: WEB_PUSH_MAX_PLAINTEXT_BYTES },
      status: 413,
    });
  }

  let uaPublicBytes: Uint8Array<ArrayBuffer>;
  let authSecretBytes: Uint8Array<ArrayBuffer>;
  try {
    uaPublicBytes = new Uint8Array(base64UrlDecode(input.keys.p256dh.trim()));
    authSecretBytes = new Uint8Array(base64UrlDecode(input.keys.auth.trim()));
  } catch (error) {
    throw new EdgeError("Invalid Web Push subscription keys", {
      cause: error,
      code: "web_push_invalid_keys",
      status: 400,
    });
  }
  if (
    uaPublicBytes.byteLength !== UNCOMPRESSED_P256_BYTES ||
    uaPublicBytes[0] !== 0x04 ||
    authSecretBytes.byteLength !== AUTH_SECRET_BYTES
  ) {
    throw new EdgeError("Invalid Web Push subscription keys", {
      code: "web_push_invalid_keys",
      status: 400,
    });
  }

  let salt: Uint8Array<ArrayBuffer>;
  if (input.salt) {
    if (input.salt.byteLength !== SALT_BYTES) {
      throw new RangeError(`Web Push salt must be ${SALT_BYTES} bytes`);
    }
    salt = new Uint8Array(input.salt);
  } else {
    salt = new Uint8Array(SALT_BYTES);
    crypto.getRandomValues(salt);
  }

  let uaPublicKey: CryptoKey;
  try {
    uaPublicKey = await crypto.subtle.importKey("raw", uaPublicBytes, { name: "ECDH", namedCurve: "P-256" }, false, []);
  } catch (error) {
    throw new EdgeError("Invalid Web Push subscription public key", {
      cause: error,
      code: "web_push_invalid_keys",
      status: 400,
    });
  }

  const ephemeralPair =
    input.serverKeyPair ??
    ((await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair);
  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeralPair.publicKey));
  if (asPublicBytes.byteLength !== UNCOMPRESSED_P256_BYTES || asPublicBytes[0] !== 0x04) {
    throw new Error("Ephemeral P-256 public key must be 65 uncompressed bytes");
  }

  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaPublicKey }, ephemeralPair.privateKey, 256),
  );
  const sharedHkdfKey = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveBits"]);
  const keyInfo = concatBytes(WEBPUSH_INFO_PREFIX, uaPublicBytes, asPublicBytes);
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits(
      { hash: "SHA-256", info: keyInfo, name: "HKDF", salt: authSecretBytes },
      sharedHkdfKey,
      256,
    ),
  );

  const ikmHkdfKey = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits", "deriveKey"]);
  const [contentKey, nonceBits] = await Promise.all([
    crypto.subtle.deriveKey(
      { hash: "SHA-256", info: AES128GCM_INFO, name: "HKDF", salt },
      ikmHkdfKey,
      { length: 128, name: "AES-GCM" },
      false,
      ["encrypt"],
    ),
    crypto.subtle.deriveBits({ hash: "SHA-256", info: NONCE_INFO, name: "HKDF", salt }, ikmHkdfKey, 96),
  ]);

  const paddedPlaintext = concatBytes(plaintext, new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ iv: new Uint8Array(nonceBits), name: "AES-GCM" }, contentKey, paddedPlaintext),
  );

  const header = new Uint8Array(SALT_BYTES + 4 + 1 + UNCOMPRESSED_P256_BYTES);
  header.set(salt, 0);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  view.setUint32(SALT_BYTES, RECORD_SIZE, false);
  header[SALT_BYTES + 4] = UNCOMPRESSED_P256_BYTES;
  header.set(asPublicBytes, SALT_BYTES + 5);

  return concatBytes(header, ciphertext);
}

export type WebPushUrgency = "high" | "low" | "normal" | "very-low";

export interface SendWebPushNotificationInput {
  /** Overrides `DEFAULT_WEB_PUSH_HOSTS` for endpoint validation. */
  allowedHosts?: readonly string[];
  /** Browser push subscription endpoint URL. */
  endpoint: string;
  fetcher?: typeof globalThis.fetch;
  now?: () => number;
  /**
   * Optional message payload (UTF-8 string or raw bytes). Omit both `payload` and `subscriptionKeys` to send a
   * privacy-first empty RFC 8030 wake push carrying no user data.
   */
  payload?: string | Uint8Array;
  /** Required whenever `payload` is provided so messages are always end-to-end encrypted (`aes128gcm`). */
  subscriptionKeys?: WebPushSubscriptionKeys;
  /** Request timeout in milliseconds. Defaults to 10000 ms. */
  timeoutMs?: number;
  /** Optional RFC 8030 collapse topic (`[A-Za-z0-9_-]{1,32}`). */
  topic?: string;
  /** Message TTL in seconds (`0` to `2419200`). Defaults to 3600. */
  ttlSeconds?: number;
  /** RFC 8030 `Urgency` hint. Defaults to `"normal"`. */
  urgency?: WebPushUrgency;
  /** VAPID token generator created with `createVapidTokenGenerator`. */
  vapid: VapidTokenGenerator;
}

function isTimeoutError(error: unknown, timeoutSignal: AbortSignal): boolean {
  if (timeoutSignal.aborted) {
    return true;
  }
  return (error instanceof Error || error instanceof DOMException) && error.name === "TimeoutError";
}

/**
 * Sends a Web Push notification (RFC 8030 + RFC 8292 VAPID, with optional RFC 8291 `aes128gcm` payload encryption)
 * and classifies the delivery outcome for `decidePushRetry`.
 *
 * Always validates the endpoint against the push-service allowlist before signing, sends `redirect: "manual"`
 * (Cloudflare Workers refuses `redirect: "error"`), treats redirects as `rejected` so signed VAPID headers never reach
 * another host, and cancels unread response bodies.
 */
export async function sendWebPushNotification(input: SendWebPushNotificationInput): Promise<PushOutcome> {
  if (!isAllowedWebPushEndpoint(input.endpoint, input.allowedHosts ? { allowedHosts: input.allowedHosts } : {})) {
    throw new EdgeError("Disallowed Web Push endpoint", { code: "web_push_invalid_endpoint", status: 400 });
  }
  const ttlSeconds = input.ttlSeconds ?? DEFAULT_PUSH_TTL_SECONDS;
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 0 || ttlSeconds > 2_419_200) {
    throw new RangeError("Web Push ttlSeconds must be an integer between 0 and 2419200");
  }
  if (input.topic !== undefined && !TOPIC_PATTERN.test(input.topic)) {
    throw new RangeError("Web Push topic must be 1-32 URL-safe base64 characters");
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError("Web Push timeoutMs must be a positive integer");
  }
  if (input.payload !== undefined && !input.subscriptionKeys) {
    throw new TypeError("Web Push payload requires subscriptionKeys for RFC 8291 encryption");
  }

  const headers: Record<string, string> = {
    Authorization: await input.vapid.getAuthorizationHeader(input.endpoint),
    TTL: String(ttlSeconds),
    Urgency: input.urgency ?? "normal",
  };
  if (input.topic !== undefined) {
    headers.Topic = input.topic;
  }

  let body: Uint8Array<ArrayBuffer> | undefined;
  if (input.payload !== undefined && input.subscriptionKeys) {
    body = await encryptWebPushPayload({ keys: input.subscriptionKeys, payload: input.payload });
    headers["Content-Encoding"] = "aes128gcm";
    headers["Content-Length"] = String(body.byteLength);
    headers["Content-Type"] = "application/octet-stream";
  }

  const fetcher: typeof globalThis.fetch = input.fetcher ?? ((url, init) => globalThis.fetch(url, init));
  const now = input.now ?? (() => Date.now());
  const timeoutSignal = AbortSignal.timeout(timeoutMs);

  let response: Response;
  try {
    response = await fetcher(input.endpoint, {
      ...(body === undefined ? {} : { body }),
      headers,
      method: "POST",
      redirect: "manual",
      signal: timeoutSignal,
    });
  } catch (error) {
    return {
      reason: isTimeoutError(error, timeoutSignal) ? "timeout" : "network_error",
      status: "retryable",
      statusCode: 0,
    };
  }

  const retryAfterMs = parseRetryAfterMs(response.headers.get("Retry-After"), now());
  const location = response.headers.get("Location") ?? undefined;
  await response.body?.cancel().catch(() => undefined);

  if (response.status >= 200 && response.status < 300) {
    return { ...(location ? { messageId: location } : {}), status: "delivered", statusCode: response.status };
  }
  if (response.status === 404 || response.status === 410) {
    return { reason: "unsubscribed", status: "invalid_token", statusCode: response.status };
  }
  if (response.status === 429) {
    return {
      reason: "rate_limited",
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      status: "rate_limited",
      statusCode: response.status,
    };
  }
  if (response.status >= 500) {
    return {
      reason: "server_error",
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      status: "retryable",
      statusCode: response.status,
    };
  }
  if (response.status >= 300 && response.status < 400) {
    return { reason: "redirect_blocked", status: "rejected", statusCode: response.status };
  }
  return { reason: "rejected", status: "rejected", statusCode: response.status };
}
