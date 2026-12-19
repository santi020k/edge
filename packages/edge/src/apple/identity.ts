import {
  createJwksCache,
  EdgeError,
  type JwksCache,
  sha256Hex,
  timingSafeEqual,
  verifyJwksJwt,
} from "../core/index.js";

const APPLE_ID_ISSUER = "https://appleid.apple.com";
const APPLE_ID_JWKS_URL = "https://appleid.apple.com/auth/keys";
const MAX_SUBJECT_LENGTH = 255;

export interface AppleIdJwksCacheOptions {
  fetcher?: typeof globalThis.fetch;
  now?: () => number;
  /** Minimum gap between refetches triggered by an unknown `kid`. Defaults to 30 seconds. */
  refreshCooldownSeconds?: number;
  /** Maximum time Apple's signing keys are reused before refetching. Defaults to 3600 seconds. */
  ttlSeconds?: number;
}

export type AppleIdJwksCache = JwksCache;

/**
 * In-memory isolate cache for Sign in with Apple's public signing keys (`https://appleid.apple.com/auth/keys`).
 * Pass it to `verifyAppleIdentityToken` on hot paths so requests share cached keys.
 */
export function createAppleIdJwksCache(options: AppleIdJwksCacheOptions = {}): AppleIdJwksCache {
  return createJwksCache({
    ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    jwksUrl: APPLE_ID_JWKS_URL,
    ...(options.now ? { now: options.now } : {}),
    ...(options.refreshCooldownSeconds === undefined ? {} : { refreshCooldownSeconds: options.refreshCooldownSeconds }),
    ...(options.ttlSeconds === undefined ? {} : { ttlSeconds: options.ttlSeconds }),
  });
}

export interface VerifyAppleIdentityTokenOptions {
  /** Expected app bundle ID or Services ID (`aud`), or an allowlist of client IDs across iOS/macOS/web. */
  clientId: string | readonly string[];
  /** Allowed clock skew for `exp` and `iat` in seconds (0 to 300). Defaults to 60. */
  clockSkewSeconds?: number;
  /**
   * Raw nonce originally passed to Sign in with Apple. It is SHA-256 hex hashed before constant-time comparison with
   * the token's `nonce` claim. Mutually exclusive with `expectedNonceHash`.
   */
  expectedNonce?: string;
  /**
   * Pre-computed SHA-256 hex hash of the expected nonce (for example when the server stores only the hash of an
   * authentication challenge). Mutually exclusive with `expectedNonce`.
   */
  expectedNonceHash?: string;
  fetcher?: typeof globalThis.fetch;
  /** Identity token (`identityToken`) returned by Sign in with Apple. */
  identityToken: string;
  /** Shared isolate JWKS cache created with `createAppleIdJwksCache`. */
  jwksCache?: AppleIdJwksCache;
  /** Optional maximum token age in seconds from `iat` (for example `600` for 10 minutes). */
  maxTokenAgeSeconds?: number;
  now?: () => number;
}

export interface AppleIdentityClaims {
  aud: string;
  authTime?: number;
  email?: string;
  emailVerified?: boolean;
  exp: number;
  iat: number;
  isPrivateEmail?: boolean;
  iss: string;
  nonce?: string;
  realUserStatus?: number;
  sub: string;
}

const JWKS_ERROR_MAP: Readonly<Record<string, { code: string; message: string; status: 401 | 503 }>> = {
  jwks_certs_unavailable: {
    code: "apple_id_certs_unavailable",
    message: "Unable to load Apple ID signing keys",
    status: 503,
  },
  jwks_invalid_audience: {
    code: "apple_id_invalid_audience",
    message: "Apple identity token audience does not match clientId",
    status: 401,
  },
  jwks_invalid_issuer: {
    code: "apple_id_invalid_issuer",
    message: "Invalid Apple identity token issuer",
    status: 401,
  },
  jwks_invalid_signature: {
    code: "apple_id_invalid_signature",
    message: "Invalid Apple identity token signature",
    status: 401,
  },
  jwks_token_alg: {
    code: "apple_id_token_alg",
    message: "Unsupported Apple identity token algorithm",
    status: 401,
  },
  jwks_token_expired: {
    code: "apple_id_token_expired",
    message: "Expired Apple identity token",
    status: 401,
  },
  jwks_token_malformed: {
    code: "apple_id_token_malformed",
    message: "Malformed Apple identity token",
    status: 401,
  },
  jwks_token_not_yet_valid: {
    code: "apple_id_token_not_yet_valid",
    message: "Apple identity token is not valid yet",
    status: 401,
  },
  jwks_token_too_old: {
    code: "apple_id_token_too_old",
    message: "Apple identity token exceeded maximum age",
    status: 401,
  },
  jwks_unknown_kid: {
    code: "apple_id_unknown_kid",
    message: "Unknown Apple ID signing key",
    status: 401,
  },
};

function mapAppleIdError(error: unknown): never {
  if (error instanceof EdgeError) {
    const mapped = JWKS_ERROR_MAP[error.code];
    if (mapped) {
      throw new EdgeError(mapped.message, {
        cause: error,
        code: mapped.code,
        expose: mapped.status < 500,
        status: mapped.status,
      });
    }
  }
  throw error;
}

function parseAppleBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  return undefined;
}

/**
 * Verifies a Sign in with Apple identity token (RS256) against Apple's public JWKS
 * (`https://appleid.apple.com/auth/keys`), enforcing `iss`, `aud` (`clientId`), `exp`, `iat`, `sub`, optional
 * `maxTokenAgeSeconds`, and optional `nonce` (hashing raw `expectedNonce` with SHA-256 automatically).
 */
export async function verifyAppleIdentityToken(options: VerifyAppleIdentityTokenOptions): Promise<AppleIdentityClaims> {
  if (options.expectedNonce !== undefined && options.expectedNonceHash !== undefined) {
    throw new TypeError("Pass either expectedNonce or expectedNonceHash, not both");
  }
  if (options.expectedNonce !== undefined && options.expectedNonce.length === 0) {
    throw new TypeError("expectedNonce must not be empty when provided");
  }
  if (options.expectedNonceHash !== undefined && options.expectedNonceHash.length === 0) {
    throw new TypeError("expectedNonceHash must not be empty when provided");
  }

  let claims: Record<string, unknown>;
  try {
    const verified = await verifyJwksJwt({
      algorithms: ["RS256"],
      audience: options.clientId,
      ...(options.clockSkewSeconds === undefined ? {} : { clockSkewSeconds: options.clockSkewSeconds }),
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      issuer: APPLE_ID_ISSUER,
      ...(options.jwksCache ? { jwksCache: options.jwksCache } : { jwksUrl: APPLE_ID_JWKS_URL }),
      ...(options.maxTokenAgeSeconds === undefined ? {} : { maxTokenAgeSeconds: options.maxTokenAgeSeconds }),
      ...(options.now ? { now: options.now } : {}),
      token: options.identityToken,
    });
    claims = verified.claims;
  } catch (error) {
    mapAppleIdError(error);
  }

  if (typeof claims.sub !== "string" || claims.sub.length === 0 || claims.sub.length > MAX_SUBJECT_LENGTH) {
    throw new EdgeError("Missing or invalid Apple identity subject", {
      code: "apple_id_missing_subject",
      status: 401,
    });
  }
  if (typeof claims.aud !== "string" || typeof claims.iat !== "number" || typeof claims.exp !== "number") {
    throw new EdgeError("Malformed Apple identity token claims", {
      code: "apple_id_token_malformed",
      status: 401,
    });
  }

  const expectedHash =
    options.expectedNonce === undefined ? options.expectedNonceHash : await sha256Hex(options.expectedNonce);
  if (
    expectedHash !== undefined &&
    (typeof claims.nonce !== "string" || !timingSafeEqual(claims.nonce.toLowerCase(), expectedHash.toLowerCase()))
  ) {
    throw new EdgeError("Apple identity token nonce mismatch", {
      code: "apple_id_invalid_nonce",
      status: 401,
    });
  }

  const emailVerified = parseAppleBoolean(claims.email_verified);
  const isPrivateEmail = parseAppleBoolean(claims.is_private_email);

  return {
    aud: claims.aud,
    ...(typeof claims.auth_time === "number" ? { authTime: claims.auth_time } : {}),
    ...(typeof claims.email === "string" ? { email: claims.email } : {}),
    ...(emailVerified === undefined ? {} : { emailVerified }),
    exp: claims.exp,
    iat: claims.iat,
    ...(isPrivateEmail === undefined ? {} : { isPrivateEmail }),
    iss: APPLE_ID_ISSUER,
    ...(typeof claims.nonce === "string" ? { nonce: claims.nonce } : {}),
    ...(typeof claims.real_user_status === "number" ? { realUserStatus: claims.real_user_status } : {}),
    sub: claims.sub,
  };
}
