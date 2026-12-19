import { base64UrlEncode } from "../core/index.js";

const encoder = new TextEncoder();

function pemToDer(pem: string): Uint8Array<ArrayBuffer> {
  const clean = pem
    .replace(/\\n/gu, "\n")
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

/**
 * Imports an App Store Connect / APNs `.p8` key (PKCS#8 PEM, ECDSA P-256) for ES256 signing. The error names the
 * option but never echoes the key.
 */
export async function importEs256PrivateKey(pem: string, optionName: string): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey("pkcs8", pemToDer(pem), { name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
    ]);
  } catch (error) {
    throw new Error(`${optionName} must be a PKCS#8 PEM ECDSA P-256 private key (.p8)`, { cause: error });
  }
}

/** Signs a compact ES256 JWT. Web Crypto already produces the raw `r || s` signature that JWS requires. */
export async function signEs256Jwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const signature = await crypto.subtle.sign(
    { hash: "SHA-256", name: "ECDSA" },
    privateKey,
    encoder.encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}
