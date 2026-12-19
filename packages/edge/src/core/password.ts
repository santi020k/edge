import { base64UrlDecode, base64UrlEncode, timingSafeEqual } from "./crypto.js";

const encoder = new TextEncoder();

/** Cloudflare Workers Web Crypto allows at most 100,000 PBKDF2 iterations. */
export const PASSWORD_HASH_ITERATIONS = 100_000;

const ALGORITHM = "pbkdf2-sha256";
const SALT_BYTES = 16;
const DIGEST_BYTES = 32;
const MIN_ALLOWED_ITERATIONS = 1000;
const MAX_ALLOWED_ITERATIONS = 600_000;
const MAX_PASSWORD_BYTES = 1024;
const ITERATIONS_PATTERN = /^\d{4,6}$/u;

export interface HashPasswordOptions {
  /**
   * PBKDF2-SHA256 iteration count. Defaults to `100_000`, which is Cloudflare Workers' Web Crypto maximum.
   * Values outside `[1_000, 600_000]` are rejected.
   */
  iterations?: number;
}

export interface VerifyPasswordOptions {
  /** Highest iteration count accepted from a stored hash, guarding against CPU exhaustion. Defaults to `100_000`. */
  maxIterations?: number;
  /** Lowest iteration count accepted from a stored hash, guarding against silent downgrades. Defaults to `100_000`. */
  minIterations?: number;
}

function assertValidIterations(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < MIN_ALLOWED_ITERATIONS || value > MAX_ALLOWED_ITERATIONS) {
    throw new RangeError(`${label} must be an integer between ${MIN_ALLOWED_ITERATIONS} and ${MAX_ALLOWED_ITERATIONS}`);
  }
}

function decodeCanonicalBase64Url(value: string, expectedBytes: number): Uint8Array<ArrayBuffer> | null {
  if (!value || value.includes("=")) {
    return null;
  }
  try {
    const bytes = new Uint8Array(base64UrlDecode(value));
    return bytes.byteLength === expectedBytes && base64UrlEncode(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}

async function derivePbkdf2Sha256(
  passwordBytes: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", passwordBytes, "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { hash: "SHA-256", iterations, name: "PBKDF2", salt },
    key,
    DIGEST_BYTES * 8,
  );
  return new Uint8Array(bits);
}

/**
 * Hashes a password with PBKDF2-SHA256 and a random 16-byte salt into
 * `pbkdf2-sha256$<iterations>$<salt>$<digest>` (unpadded base64url). Defaults to `100_000` iterations, the maximum
 * Cloudflare Workers Web Crypto permits.
 */
export async function hashPassword(password: string, options: HashPasswordOptions = {}): Promise<string> {
  if (typeof password !== "string" || password.length === 0) {
    throw new RangeError("Password must be a non-empty string");
  }
  const passwordBytes = new Uint8Array(encoder.encode(password));
  if (passwordBytes.byteLength > MAX_PASSWORD_BYTES) {
    throw new RangeError(`Password must be at most ${MAX_PASSWORD_BYTES} UTF-8 bytes`);
  }
  const iterations = options.iterations ?? PASSWORD_HASH_ITERATIONS;
  assertValidIterations(iterations, "hashPassword iterations");

  const salt = new Uint8Array(SALT_BYTES);
  crypto.getRandomValues(salt);
  const digest = await derivePbkdf2Sha256(passwordBytes, salt, iterations);
  return `${ALGORITHM}$${iterations}$${base64UrlEncode(salt)}$${base64UrlEncode(digest)}`;
}

/**
 * Verifies a password against a stored `pbkdf2-sha256$<iterations>$<salt>$<digest>` hash in constant time.
 * Malformed hashes, non-canonical base64url segments, empty or overlong passwords, and iteration counts outside
 * `[minIterations, maxIterations]` return `false` without throwing.
 */
export async function verifyPassword(
  password: string,
  storedHash: string,
  options: VerifyPasswordOptions = {},
): Promise<boolean> {
  const minIterations = options.minIterations ?? PASSWORD_HASH_ITERATIONS;
  const maxIterations = options.maxIterations ?? PASSWORD_HASH_ITERATIONS;
  assertValidIterations(minIterations, "verifyPassword minIterations");
  assertValidIterations(maxIterations, "verifyPassword maxIterations");
  if (minIterations > maxIterations) {
    throw new RangeError("verifyPassword minIterations cannot exceed maxIterations");
  }

  if (typeof password !== "string" || password.length === 0 || typeof storedHash !== "string") {
    return false;
  }
  const passwordBytes = new Uint8Array(encoder.encode(password));
  if (passwordBytes.byteLength > MAX_PASSWORD_BYTES) {
    return false;
  }

  const segments = storedHash.split("$");
  if (segments.length !== 4) {
    return false;
  }
  const [algorithm, iterationsRaw, saltSegment, digestSegment] = segments as [string, string, string, string];
  if (algorithm !== ALGORITHM || !ITERATIONS_PATTERN.test(iterationsRaw)) {
    return false;
  }
  const iterations = Number(iterationsRaw);
  if (iterations < minIterations || iterations > maxIterations) {
    return false;
  }

  const salt = decodeCanonicalBase64Url(saltSegment, SALT_BYTES);
  const expectedDigest = decodeCanonicalBase64Url(digestSegment, DIGEST_BYTES);
  if (!salt || !expectedDigest) {
    return false;
  }

  try {
    const candidate = await derivePbkdf2Sha256(passwordBytes, salt, iterations);
    return timingSafeEqual(candidate, expectedDigest);
  } catch {
    return false;
  }
}
