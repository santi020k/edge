import { base64UrlDecodeString, base64UrlEncode, hmacSha256Base64Url, timingSafeEqual } from "./crypto.js";

const PURPOSE_PATTERN = /^[\w.:-]{1,64}$/u;
const BASE64URL_PATTERN = /^[\w-]+$/u;
/** Longer input is refused before any hashing, so a request cannot make verification do unbounded work. */
const MAX_TOKEN_LENGTH = 8192;

export interface CreateSignedTokenInput {
  /** JSON claims to carry, such as `{ groupId, deviceId }`. They are signed, not encrypted: never put secrets here. */
  claims: Record<string, unknown>;
  now?: () => number;
  /**
   * What the token is for, such as `room` or `oauth-state`. It is part of the signature, so a token issued for one
   * purpose never verifies for another, even when both use the same secret.
   */
  purpose: string;
  secret: string;
  ttlSeconds: number;
}

export interface VerifySignedTokenInput {
  now?: () => number;
  purpose: string;
  secret: string;
  token: string;
}

/** Why a token was refused: its shape, its signature (wrong secret, purpose, or edited claims), or its age. */
export type SignedTokenFailure = "expired" | "invalid" | "malformed";

export type SignedTokenResult =
  | { claims: Record<string, unknown>; exp: number; valid: true }
  | { reason: SignedTokenFailure; valid: false };

function requireKeyMaterial(secret: string, purpose: string): void {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new TypeError("Signed tokens need a non-empty secret");
  }
  if (!PURPOSE_PATTERN.test(purpose)) {
    throw new TypeError("Signed token purpose must be 1-64 letters, digits, or . _ : -");
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Signs JSON claims with HMAC-SHA256 into `<payload>.<signature>`, both base64url, with an `exp` claim in Unix
 * seconds. Use it for short-lived, stateless tokens such as OAuth `state`, invitation links, or WebSocket room access.
 */
export async function createSignedToken(input: CreateSignedTokenInput): Promise<string> {
  requireKeyMaterial(input.secret, input.purpose);
  if (!Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds < 1) {
    throw new RangeError("Signed token ttlSeconds must be a positive integer");
  }
  if (!isPlainObject(input.claims)) {
    throw new TypeError("Signed token claims must be a plain object");
  }
  if (Object.hasOwn(input.claims, "exp")) {
    throw new TypeError("Signed token claims must not set exp; it comes from ttlSeconds");
  }
  const nowSeconds = Math.floor((input.now ?? (() => Date.now()))() / 1000);
  const payload = base64UrlEncode(JSON.stringify({ ...input.claims, exp: nowSeconds + input.ttlSeconds }));
  const signature = await hmacSha256Base64Url(input.secret, `${input.purpose}:${payload}`);
  return `${payload}.${signature}`;
}

/**
 * Checks the signature, then the expiry, in constant time for the signature. It never throws for a bad token: the
 * result says why it was refused, so callers choose the response. Claims come back without `exp`, which is separate.
 */
export async function verifySignedToken(input: VerifySignedTokenInput): Promise<SignedTokenResult> {
  requireKeyMaterial(input.secret, input.purpose);
  const token = typeof input.token === "string" ? input.token : "";
  const [payload, signature, extra] = token.split(".");
  if (
    token.length > MAX_TOKEN_LENGTH ||
    !payload ||
    !signature ||
    extra !== undefined ||
    !BASE64URL_PATTERN.test(payload) ||
    !BASE64URL_PATTERN.test(signature)
  ) {
    return { reason: "malformed", valid: false };
  }
  const expected = await hmacSha256Base64Url(input.secret, `${input.purpose}:${payload}`);
  if (!timingSafeEqual(signature, expected)) {
    return { reason: "invalid", valid: false };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(base64UrlDecodeString(payload));
  } catch {
    return { reason: "malformed", valid: false };
  }
  if (!isPlainObject(decoded) || !Number.isSafeInteger(decoded.exp)) {
    return { reason: "malformed", valid: false };
  }
  const { exp, ...claims } = decoded;
  const nowSeconds = Math.floor((input.now ?? (() => Date.now()))() / 1000);
  if ((exp as number) <= nowSeconds) {
    return { reason: "expired", valid: false };
  }
  return { claims, exp: exp as number, valid: true };
}
