import { importEs256PrivateKey, signEs256Jwt } from "./jwt.js";

/** App Store Connect API limits tokens to 20 minutes; StoreKit Server API (`bundleId` set) allows 60 minutes. */
const ASC_MAX_TTL_SECONDS = 1200;
const STOREKIT_MAX_TTL_SECONDS = 3600;
const DEFAULT_ASC_TTL_SECONDS = 900;
const DEFAULT_STOREKIT_TTL_SECONDS = 600;
const MIN_TTL_SECONDS = 60;
const DEFAULT_REFRESH_MARGIN_SECONDS = 60;

export interface AppStoreConnectTokenGeneratorOptions {
  /**
   * Optional app bundle ID (`bid` claim). Required for the App Store Server API (In-App Purchase keys); omit for
   * general App Store Connect API keys (Analytics, TestFlight, Releases).
   */
  bundleId?: string;
  /** Issuer ID from App Store Connect (Users and Access, Integrations). */
  issuerId: string;
  /** Key ID of the `.p8` signing key. */
  keyId: string;
  now?: () => number;
  /** Contents of the PKCS#8 PEM ECDSA P-256 `.p8` key. Escaped `\n` sequences are accepted. */
  privateKeyPem: string;
  /** Seconds before expiry to mint a fresh token. Must be non-negative and less than `ttlSeconds`. Defaults to 60. */
  refreshMarginSeconds?: number;
  /** Optional App Store Connect API `scope` restrictions, such as `["GET /v1/apps"]`. */
  scope?: readonly string[];
  /**
   * Token lifetime in seconds. Defaults to 900 (15 minutes) for App Store Connect API keys (max 1200) and 600
   * (10 minutes) when `bundleId` is set for StoreKit Server API keys (max 3600).
   */
  ttlSeconds?: number;
}

export interface AppStoreConnectTokenGenerator {
  /** Resolves a cached ES256 JWT or mints a fresh one. Concurrent callers share one signing operation. */
  getToken: () => Promise<string>;
}

/**
 * Signs and caches short-lived ES256 JWTs for the App Store Connect API (`aud: "appstoreconnect-v1"`) and the App
 * Store Server API (when `bundleId` is set). The private key is imported once on first use, concurrent calls share
 * one signing operation, and errors never echo the private key or token.
 */
export function createAppStoreConnectTokenGenerator(
  options: AppStoreConnectTokenGeneratorOptions,
): AppStoreConnectTokenGenerator {
  for (const name of ["issuerId", "keyId"] as const) {
    if (typeof options[name] !== "string" || options[name].trim() === "") {
      throw new Error(`${name} is required`);
    }
  }
  if (options.bundleId !== undefined && (typeof options.bundleId !== "string" || options.bundleId.trim() === "")) {
    throw new Error("bundleId must be a non-empty string when provided");
  }
  if (
    options.scope !== undefined &&
    (options.scope.length === 0 || !options.scope.every((entry) => typeof entry === "string" && entry.trim() !== ""))
  ) {
    throw new Error("scope must contain non-empty strings when provided");
  }

  const maxTtl = options.bundleId === undefined ? ASC_MAX_TTL_SECONDS : STOREKIT_MAX_TTL_SECONDS;
  const ttlSeconds =
    options.ttlSeconds ?? (options.bundleId === undefined ? DEFAULT_ASC_TTL_SECONDS : DEFAULT_STOREKIT_TTL_SECONDS);
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < MIN_TTL_SECONDS || ttlSeconds > maxTtl) {
    throw new RangeError(`ttlSeconds must be an integer between ${MIN_TTL_SECONDS} and ${maxTtl}`);
  }
  const refreshMarginSeconds = options.refreshMarginSeconds ?? DEFAULT_REFRESH_MARGIN_SECONDS;
  if (!Number.isSafeInteger(refreshMarginSeconds) || refreshMarginSeconds < 0 || refreshMarginSeconds >= ttlSeconds) {
    throw new RangeError("refreshMarginSeconds must be a non-negative integer smaller than ttlSeconds");
  }

  const now = options.now ?? (() => Date.now());
  const issuerId = options.issuerId.trim();
  const keyId = options.keyId.trim();
  const bundleId = options.bundleId?.trim();
  const scope = options.scope ? options.scope.map((entry) => entry.trim()) : undefined;

  let signingKey: CryptoKey | undefined;
  let cachedToken: { expiresAtSec: number; jwt: string } | undefined;
  let pendingToken: Promise<string> | undefined;

  const createToken = async (): Promise<string> => {
    signingKey ??= await importEs256PrivateKey(options.privateKeyPem, "privateKeyPem");
    const issuedAt = Math.floor(now() / 1000);
    const expiresAt = issuedAt + ttlSeconds;
    const payload: Record<string, unknown> = {
      aud: "appstoreconnect-v1",
      ...(bundleId === undefined ? {} : { bid: bundleId }),
      exp: expiresAt,
      iat: issuedAt,
      iss: issuerId,
      ...(scope === undefined ? {} : { scope }),
    };
    const jwt = await signEs256Jwt(signingKey, { alg: "ES256", kid: keyId, typ: "JWT" }, payload);
    cachedToken = { expiresAtSec: expiresAt, jwt };
    return jwt;
  };

  return {
    getToken: () => {
      if (cachedToken && Math.floor(now() / 1000) < cachedToken.expiresAtSec - refreshMarginSeconds) {
        return Promise.resolve(cachedToken.jwt);
      }
      pendingToken ??= createToken().finally(() => {
        pendingToken = undefined;
      });
      return pendingToken;
    },
  };
}
