import { base64UrlDecode, base64UrlDecodeString, EdgeError } from "@santi020k/edge-core";
import { APPLE_ROOT_CA_G3_SHA256, verifyAppleCertificateChain } from "./x509.js";

const encoder = new TextEncoder();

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

/** Narrows an untrusted JSON field (such as a nested `signedTransactionInfo`) to a JWS string, or throws `400`. */
export function requireJws(value: unknown): string {
  if (typeof value !== "string") {
    throw malformedJws();
  }
  return value;
}

/**
 * Splits and base64url-decodes a compact JWS. Performs NO signature or certificate verification; never trust the
 * returned payload or `x5c` header without verifying it first.
 */
export function decodeCompactJws<T>(jws: string): DecodedJws<T> {
  const parts = requireJws(jws).split(".");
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
