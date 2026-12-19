import { EdgeError, hmacSha256Hex, timingSafeEqual } from "../core/index.js";

const HEX_SHA256_PATTERN = /^[\da-f]{64}$/u;
const MAX_CHALLENGE_LENGTH = 512;

export interface VerifyHmacSha256SignatureInput {
  /** Exact raw request body bytes or UTF-8 string. Never re-serialize parsed JSON. */
  payload: string | Uint8Array;
  /** Expected literal prefix before the 64-character hex digest. Defaults to `"sha256="`. Pass `""` for bare hex. */
  prefix?: string;
  secret: string;
  signatureHeader: string;
}

/**
 * Verifies an HMAC-SHA256 webhook signature header (such as `X-Hub-Signature-256: sha256=<hex>` from Meta,
 * WhatsApp, Instagram, or GitHub) over the exact raw request body in constant time.
 */
export async function verifyHmacSha256Signature(input: VerifyHmacSha256SignatureInput): Promise<void> {
  if (typeof input.secret !== "string" || input.secret.length === 0) {
    throw new TypeError("verifyHmacSha256Signature requires a non-empty secret");
  }
  const prefix = input.prefix ?? "sha256=";
  const trimmed = typeof input.signatureHeader === "string" ? input.signatureHeader.trim() : "";
  if (!trimmed.startsWith(prefix)) {
    throw new EdgeError("Malformed webhook signature header", {
      code: "webhook_signature_malformed",
      status: 401,
    });
  }
  const digest = trimmed.slice(prefix.length).toLowerCase();
  if (!HEX_SHA256_PATTERN.test(digest)) {
    throw new EdgeError("Malformed webhook signature header", {
      code: "webhook_signature_malformed",
      status: 401,
    });
  }
  const expected = await hmacSha256Hex(input.secret, input.payload);
  if (!timingSafeEqual(digest, expected)) {
    throw new EdgeError("Invalid webhook signature", {
      code: "webhook_signature_invalid",
      status: 401,
    });
  }
}

export interface VerifyMetaWebhookInput {
  /** Meta App Secret from the Meta Developer dashboard. */
  appSecret: string;
  /** Exact raw request body bytes (for example from `readBodyBytes`) or UTF-8 string. */
  payload: string | Uint8Array;
  /** Value of the `X-Hub-Signature-256` request header. */
  signatureHeader: string;
}

/**
 * Verifies a Meta / WhatsApp / Instagram webhook `X-Hub-Signature-256` header (`sha256=<hex>`) over the raw body
 * in constant time.
 */
export function verifyMetaWebhook(input: VerifyMetaWebhookInput): Promise<void> {
  if (typeof input.appSecret !== "string" || input.appSecret.length === 0) {
    throw new TypeError("verifyMetaWebhook requires a non-empty appSecret");
  }
  return verifyHmacSha256Signature({
    payload: input.payload,
    prefix: "sha256=",
    secret: input.appSecret,
    signatureHeader: input.signatureHeader,
  });
}

export interface VerifyMetaWebhookChallengeInput {
  /** Incoming `GET` webhook verification request (`context.req.raw`) or parsed `URL`. */
  request: Pick<Request, "url"> | URL;
  /** Expected `hub.verify_token` secret configured in the Meta webhook subscription. */
  verifyToken: string;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies a Meta / WhatsApp / Instagram webhook subscription handshake (`GET` with `hub.mode=subscribe`,
 * `hub.verify_token`, and `hub.challenge`) using constant-time comparison for the verify token.
 */
export function verifyMetaWebhookChallenge(input: VerifyMetaWebhookChallengeInput): { challenge: string } {
  if (typeof input.verifyToken !== "string" || input.verifyToken.length === 0) {
    throw new TypeError("verifyMetaWebhookChallenge requires a non-empty verifyToken");
  }
  const url = input.request instanceof URL ? input.request : new URL(input.request.url);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");
  if (
    mode !== "subscribe" ||
    token === null ||
    !timingSafeEqual(token, input.verifyToken) ||
    !challenge ||
    challenge.length > MAX_CHALLENGE_LENGTH ||
    hasControlCharacter(challenge)
  ) {
    throw new EdgeError("Webhook verification challenge failed", {
      code: "meta_webhook_challenge_failed",
      status: 403,
    });
  }
  return { challenge };
}
