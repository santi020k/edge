import type { FetchMockHandler, RecordedRequest } from "./http.js";

const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const RESEND_EMAILS_URL = "https://api.resend.com/emails";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function notFound(request: RecordedRequest): Response {
  return Response.json({ error: `No mock for ${request.method} ${request.url}` }, { status: 404 });
}

export interface MockTurnstileOptions {
  action?: string;
  errorCodes?: readonly string[];
  hostname?: string;
  /** Defaults to `true`. */
  success?: boolean;
}

/**
 * Fetch handler that answers Turnstile `siteverify` calls. It returns 404 for every other URL, so a test fails loudly
 * if code calls an unexpected endpoint.
 */
export function mockTurnstileSiteverify(options: MockTurnstileOptions = {}): FetchMockHandler {
  return (request) => {
    if (request.method !== "POST" || request.url !== TURNSTILE_SITEVERIFY_URL) {
      return notFound(request);
    }
    const success = options.success ?? true;
    return Response.json({
      ...(options.action ? { action: options.action } : {}),
      "error-codes": [...(options.errorCodes ?? (success ? [] : ["invalid-input-response"]))],
      ...(options.hostname ? { hostname: options.hostname } : {}),
      success,
    });
  };
}

export interface MockResendEmails {
  handler: FetchMockHandler;
  /** JSON bodies of the accepted send requests, in order. */
  sent: readonly Record<string, unknown>[];
}

/**
 * Fetch handler that accepts Resend `POST /emails` calls with a bearer key and answers with a sequential `id`
 * (`email_1`, `email_2`, …). Pass `failWith` to answer every send with that HTTP status instead.
 */
export function mockResendEmails(options: { failWith?: number } = {}): MockResendEmails {
  const sent: Record<string, unknown>[] = [];
  return {
    handler: (request) => {
      if (request.method !== "POST" || request.url !== RESEND_EMAILS_URL) {
        return notFound(request);
      }
      if (!request.headers.authorization?.startsWith("Bearer ")) {
        return Response.json({ message: "Missing API key", name: "missing_api_key" }, { status: 401 });
      }
      if (options.failWith !== undefined) {
        return Response.json({ message: "Mocked failure", name: "application_error" }, { status: options.failWith });
      }
      sent.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
      return Response.json({ id: `email_${sent.length}` });
    },
    sent,
  };
}

export interface Es256TestSigner {
  /** PKCS#8 PEM encoding of the P-256 private key, for APNs and App Store Connect token generators. */
  privateKeyPem: string;
  /** Public half of the generated P-256 key, for verifiers that accept a trusted key. */
  publicKey: CryptoKey;
  /** Signs `payload` as a compact JWS with `alg: "ES256"` plus any extra header fields. */
  sign: (payload: unknown, header?: Record<string, unknown>) => Promise<string>;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function toPkcs8Pem(der: ArrayBuffer): string {
  const base64 = toBase64(new Uint8Array(der));
  const lines = base64.match(/.{1,64}/gu) ?? [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----`;
}

/**
 * Generates a P-256 key pair and signs compact ES256 JWS with it, such as StoreKit-shaped payloads for verifiers given
 * the matching `publicKey` (`trustedPublicKey` in `@santi020k/edge/apple`), plus `privateKeyPem` for `.p8` callers.
 */
export async function createEs256TestSigner(): Promise<Es256TestSigner> {
  const keyPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const privateKeyPem = toPkcs8Pem(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
  return {
    privateKeyPem,
    publicKey: keyPair.publicKey,
    sign: async (payload, header = {}) => {
      const encodedHeader = toBase64Url(encoder.encode(JSON.stringify({ ...header, alg: "ES256" })));
      const encodedPayload = toBase64Url(encoder.encode(JSON.stringify(payload)));
      const signingInput = `${encodedHeader}.${encodedPayload}`;
      const signature = await crypto.subtle.sign(
        { hash: "SHA-256", name: "ECDSA" },
        keyPair.privateKey,
        encoder.encode(signingInput),
      );
      return `${signingInput}.${toBase64Url(new Uint8Array(signature))}`;
    },
  };
}

export interface Rs256TestSigner {
  /** Returns a JWKS response body `{ keys: [publicJwk] }` ready for `Response.json(signer.jwks())`. */
  jwks: () => { keys: [JsonWebKey & { alg: "RS256"; kid: string; use: "sig" }] };
  kid: string;
  /** PKCS#8 PEM encoding of the RSA private key, compatible with Google service account token sources. */
  privateKeyPem: string;
  publicJwk: JsonWebKey & { alg: "RS256"; kid: string; use: "sig" };
  publicKey: CryptoKey;
  /** Signs `payload` as a compact RS256 JWT with `kid` and `typ: "JWT"` plus any header overrides. */
  sign: (payload: unknown, header?: Record<string, unknown>) => Promise<string>;
}

/**
 * Generates a 2048-bit RSA key pair for testing JWKS-verified RS256 JWTs (Cloudflare Access, Google Pub/Sub, Sign in
 * with Apple, or `verifyJwksJwt`) and Google service account assertions (`privateKeyPem`).
 */
export async function createRs256TestSigner(options: { kid?: string } = {}): Promise<Rs256TestSigner> {
  const kid = options.kid ?? `test-rsa-${crypto.randomUUID().slice(0, 8)}`;
  const keyPair = (await crypto.subtle.generateKey(
    {
      hash: "SHA-256",
      modulusLength: 2048,
      name: "RSASSA-PKCS1-v1_5",
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const exportedJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const publicJwk: JsonWebKey & { alg: "RS256"; kid: string; use: "sig" } = {
    ...exportedJwk,
    alg: "RS256",
    kid,
    use: "sig",
  };
  const privateKeyPem = toPkcs8Pem(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));

  return {
    jwks: () => ({ keys: [publicJwk] }),
    kid,
    privateKeyPem,
    publicJwk,
    publicKey: keyPair.publicKey,
    sign: async (payload, header = {}) => {
      const encodedHeader = toBase64Url(encoder.encode(JSON.stringify({ alg: "RS256", kid, typ: "JWT", ...header })));
      const encodedPayload = toBase64Url(encoder.encode(JSON.stringify(payload)));
      const signingInput = `${encodedHeader}.${encodedPayload}`;
      const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, encoder.encode(signingInput));
      return `${signingInput}.${toBase64Url(new Uint8Array(signature))}`;
    },
  };
}

export interface VapidTestKeyPair {
  /** 43-character base64url VAPID P-256 private key (`d`). */
  privateKey: string;
  /** 87-character base64url uncompressed VAPID P-256 public key. */
  publicKey: string;
  /** ECDSA P-256 `CryptoKey` for verifying VAPID JWT signatures in tests. */
  verifyKey: CryptoKey;
}

/** Generates a real P-256 VAPID key pair in standard RFC 8292 base64url format for Web Push tests. */
export async function createVapidTestKeyPair(): Promise<VapidTestKeyPair> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const rawPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const jwkPrivate = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (!jwkPrivate.d) {
    throw new Error("Generated P-256 key pair is missing private coordinate d");
  }
  return {
    privateKey: jwkPrivate.d,
    publicKey: toBase64Url(rawPublic),
    verifyKey: pair.publicKey,
  };
}

export interface WebPushTestSubscription {
  auth: string;
  /** Decrypts an RFC 8291 `aes128gcm` push request body back into raw plaintext bytes. */
  decrypt: (body: Uint8Array) => Promise<Uint8Array<ArrayBuffer>>;
  /** Decrypts an RFC 8291 `aes128gcm` push request body back into a UTF-8 string. */
  decryptText: (body: Uint8Array) => Promise<string>;
  endpoint: string;
  keys: { auth: string; p256dh: string };
  p256dh: string;
}

const WEBPUSH_INFO_PREFIX = encoder.encode("WebPush: info\0");
const AES128GCM_INFO = encoder.encode("Content-Encoding: aes128gcm\0");
const NONCE_INFO = encoder.encode("Content-Encoding: nonce\0");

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
 * Generates a realistic browser Web Push subscription (`endpoint`, `p256dh`, `auth`) with matching `decrypt` and
 * `decryptText` helpers implementing RFC 8291 `aes128gcm` decryption for end-to-end push tests.
 */
export async function createWebPushTestSubscription(
  options: { endpoint?: string } = {},
): Promise<WebPushTestSubscription> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const uaPublicBytes = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const authSecretBytes = new Uint8Array(16);
  crypto.getRandomValues(authSecretBytes);

  const p256dh = toBase64Url(uaPublicBytes);
  const auth = toBase64Url(authSecretBytes);
  const endpoint = options.endpoint ?? `https://fcm.googleapis.com/fcm/send/test-${crypto.randomUUID()}`;

  const decrypt = async (body: Uint8Array): Promise<Uint8Array<ArrayBuffer>> => {
    if (body.byteLength < 86 + 17) {
      throw new Error("RFC 8291 aes128gcm body is too short");
    }
    const salt = new Uint8Array(body.subarray(0, 16));
    const keyIdLength = body[20];
    if (keyIdLength !== 65) {
      throw new Error(`Unexpected aes128gcm keyid length: ${String(keyIdLength)}`);
    }
    const asPublicBytes = new Uint8Array(body.subarray(21, 86));
    const ciphertext = new Uint8Array(body.subarray(86));
    const asPublicKey = await crypto.subtle.importKey(
      "raw",
      asPublicBytes,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    const sharedSecret = new Uint8Array(
      await crypto.subtle.deriveBits({ name: "ECDH", public: asPublicKey }, pair.privateKey, 256),
    );
    const sharedHkdfKey = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveBits"]);
    const ikm = new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          hash: "SHA-256",
          info: concatBytes(WEBPUSH_INFO_PREFIX, uaPublicBytes, asPublicBytes),
          name: "HKDF",
          salt: authSecretBytes,
        },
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
        ["decrypt"],
      ),
      crypto.subtle.deriveBits({ hash: "SHA-256", info: NONCE_INFO, name: "HKDF", salt }, ikmHkdfKey, 96),
    ]);
    const padded = new Uint8Array(
      await crypto.subtle.decrypt({ iv: new Uint8Array(nonceBits), name: "AES-GCM" }, contentKey, ciphertext),
    );
    let end = padded.byteLength - 1;
    while (end >= 0 && padded[end] === 0) {
      end -= 1;
    }
    if (end < 0 || padded[end] !== 0x02) {
      throw new Error("Missing RFC 8188 final record delimiter (0x02)");
    }
    return new Uint8Array(padded.subarray(0, end));
  };

  return {
    auth,
    decrypt,
    decryptText: async (body) => decoder.decode(await decrypt(body)),
    endpoint,
    keys: { auth, p256dh },
    p256dh,
  };
}
