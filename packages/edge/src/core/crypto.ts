const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toHex(bytes: Uint8Array): string {
  let result = "";
  for (const byte of bytes) {
    result += byte.toString(16).padStart(2, "0");
  }
  return result;
}

export function fromHex(hex: string): Uint8Array {
  const normalized = hex.trim();
  if (normalized.length % 2 !== 0 || !/^[\da-f]*$/iu.test(normalized)) {
    throw new Error("Invalid hexadecimal input");
  }
  const output = new Uint8Array(normalized.length / 2);
  for (let index = 0; index < output.length; index += 1) {
    output[index] = Number.parseInt(normalized.slice(index * 2, index * 2 + 2), 16);
  }
  return output;
}

export function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

const BASE64URL_PATTERN = /^[\w-]*={0,2}$/u;

/** Decodes base64url (RFC 4648 §5). Rejects standard-base64 characters, whitespace, and impossible lengths. */
export function base64UrlDecode(input: string): Uint8Array {
  const withoutPadding = input.replace(/=+$/u, "");
  if (!BASE64URL_PATTERN.test(input) || withoutPadding.length % 4 === 1) {
    throw new Error("Invalid base64url input");
  }
  const normalized = withoutPadding.replace(/-/gu, "+").replace(/_/gu, "/");
  const paddingLength = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(paddingLength);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function base64UrlDecodeString(input: string): string {
  return decoder.decode(base64UrlDecode(input));
}

export async function hmacSha256Bytes(secret: string, message: Uint8Array | string): Promise<Uint8Array> {
  if (!secret) {
    throw new Error("HMAC secret must not be empty");
  }
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { hash: "SHA-256", name: "HMAC" }, false, [
    "sign",
  ]);
  const data = typeof message === "string" ? encoder.encode(message) : new Uint8Array(message);
  const signature = await crypto.subtle.sign("HMAC", key, data);
  return new Uint8Array(signature);
}

export async function hmacSha256Hex(secret: string, message: Uint8Array | string): Promise<string> {
  return toHex(await hmacSha256Bytes(secret, message));
}

export async function hmacSha256Base64Url(secret: string, message: Uint8Array | string): Promise<string> {
  return base64UrlEncode(await hmacSha256Bytes(secret, message));
}

export async function sha256Hex(input: Uint8Array | string): Promise<string> {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  const buffer = new Uint8Array(bytes).buffer;
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return toHex(new Uint8Array(digest));
}

/**
 * Constant-time equality comparison for strings or byte arrays.
 *
 * Running time depends only on the longer input's length, never on where the first mismatch occurs. Inputs of
 * different lengths always compare unequal. Strings are compared by their UTF-8 bytes.
 */
export function timingSafeEqual(left: Uint8Array | string, right: Uint8Array | string): boolean {
  const leftBytes = typeof left === "string" ? encoder.encode(left) : left;
  const rightBytes = typeof right === "string" ? encoder.encode(right) : right;
  const maxLength = Math.max(leftBytes.length, rightBytes.length);
  let mismatch = leftBytes.length ^ rightBytes.length;
  for (let index = 0; index < maxLength; index += 1) {
    mismatch |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return mismatch === 0;
}

/** Derives a non-reversible, scope-separated HMAC digest so raw IPs or emails are never persisted. */
export function hashIdentifier(secret: string, scope: string, value: string): Promise<string> {
  return hmacSha256Hex(secret, `${scope}:${value}`);
}

export function randomToken(byteLength = 32): string {
  if (!Number.isInteger(byteLength) || byteLength < 16 || byteLength > 128) {
    throw new RangeError("byteLength must be an integer between 16 and 128");
  }
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}
