import { base64UrlDecode, base64UrlDecodeString } from "./crypto.js";
import { EdgeError } from "./errors.js";

const encoder = new TextEncoder();

const DEFAULT_JWKS_TTL_SECONDS = 3600;
const DEFAULT_JWKS_REFRESH_COOLDOWN_SECONDS = 30;
const DEFAULT_CLOCK_SKEW_SECONDS = 60;
const MAX_CLOCK_SKEW_SECONDS = 300;
const DEFAULT_JWKS_TIMEOUT_MS = 10_000;
const MAX_JWT_LENGTH = 16_384;

export type JwksAlgorithm = "ES256" | "RS256";

interface JwkEntry extends JsonWebKey {
  alg?: string;
  crv?: string;
  kid?: string;
  kty?: string;
  use?: string;
}

interface JwksPayload {
  keys?: JwkEntry[];
}

interface LoadedJwks {
  freshnessSeconds: number | undefined;
  jwks: JwksPayload;
}

interface JwksCacheEntry {
  expiresAt: number;
  fetchedAt: number;
  imported: Map<string, Promise<CryptoKey>>;
  jwks: JwksPayload;
}

export interface JwksCacheOptions {
  /** Allows `http:` JWKS URLs (for local tests only). Defaults to `false`. */
  allowHttp?: boolean;
  fetcher?: typeof globalThis.fetch;
  /** HTTPS URL of the issuer's JSON Web Key Set. */
  jwksUrl: string;
  now?: () => number;
  /** Minimum gap between refetches triggered by an unknown `kid`. Defaults to `30` seconds. */
  refreshCooldownSeconds?: number;
  /** Timeout for each JWKS HTTP request in milliseconds. Defaults to `10_000` ms. */
  timeoutMs?: number;
  /**
   * Maximum time a fetched JWKS is reused. Defaults to `3600` seconds. A shorter `Cache-Control: max-age` on the
   * response wins so rotated keys are never cached longer than the issuer permits.
   */
  ttlSeconds?: number;
}

export interface JwksCache {
  /** Resolves a verification `CryptoKey` for `kid` and `alg`, or `undefined` if the issuer does not publish it. */
  getSigningKey: (input: {
    alg: JwksAlgorithm;
    fetcher?: typeof globalThis.fetch;
    kid: string;
  }) => Promise<CryptoKey | undefined>;
}

export interface VerifyJwksJwtOptions {
  /** Permitted JWS `alg` values. Defaults to `["RS256"]`. */
  algorithms?: readonly JwksAlgorithm[];
  /** Expected `aud` claim value or allowlist of accepted audiences. */
  audience: string | readonly string[];
  /** Allowed clock skew for `exp`, `iat`, and `nbf` in seconds (`0` to `300`). Defaults to `60`. */
  clockSkewSeconds?: number;
  fetcher?: typeof globalThis.fetch;
  /** Expected `iss` claim value or allowlist of accepted issuers. */
  issuer: string | readonly string[];
  /** Shared isolate JWKS cache created with `createJwksCache`. */
  jwksCache?: JwksCache;
  /** Direct JWKS URL used when `jwksCache` is omitted. Every call fetches the JWKS without a cache. */
  jwksUrl?: string;
  /** Optional maximum token age in seconds from `iat`. Requires a numeric `iat` claim when set. */
  maxTokenAgeSeconds?: number;
  now?: () => number;
  token: string;
}

export interface VerifiedJwksJwt {
  claims: Record<string, unknown>;
  header: { alg: JwksAlgorithm; kid: string } & Record<string, unknown>;
}

function jwksAuthError(message: string, code: string, cause?: unknown): EdgeError {
  return new EdgeError(message, { cause, code, status: 401 });
}

function certsUnavailable(cause?: unknown): EdgeError {
  return new EdgeError("Unable to load JWKS signing keys", {
    cause,
    code: "jwks_certs_unavailable",
    expose: false,
    status: 503,
  });
}

function validateJwksUrl(url: string, allowHttp: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    throw new TypeError("jwksUrl must be a valid URL", { cause: error });
  }
  const permitted = parsed.protocol === "https:" || (allowHttp && parsed.protocol === "http:");
  if (!permitted || parsed.username !== "" || parsed.password !== "") {
    throw new TypeError("jwksUrl must be an HTTPS URL without embedded credentials");
  }
  return parsed.href;
}

function resolveNonNegativeSeconds(value: number | undefined, fallback: number, name: string): number {
  const seconds = value ?? fallback;
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError(`createJwksCache ${name} must be a non-negative finite number`);
  }
  return seconds;
}

function readFreshnessSeconds(headers: Headers): number | undefined {
  const cacheControl = headers.get("Cache-Control");
  if (!cacheControl) {
    return undefined;
  }
  let maxAge: number | undefined;
  for (const directive of cacheControl.split(",")) {
    const [rawName = "", rawValue = ""] = directive.split("=");
    const name = rawName.trim().toLowerCase();
    if (name === "no-store" || name === "no-cache") {
      return 0;
    }
    const value = rawValue.trim().replace(/^"(.*)"$/u, "$1");
    if (name === "max-age" && /^\d{1,10}$/u.test(value)) {
      maxAge = Number(value);
    }
  }
  if (maxAge === undefined) {
    return undefined;
  }
  const ageHeader = headers.get("Age")?.trim() ?? "";
  const age = /^\d{1,10}$/u.test(ageHeader) ? Number(ageHeader) : 0;
  return Math.max(0, maxAge - age);
}

async function loadJwks(url: string, fetcher: typeof globalThis.fetch, timeoutMs: number): Promise<LoadedJwks> {
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw certsUnavailable(error);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw certsUnavailable();
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw certsUnavailable(error);
  }
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as JwksPayload).keys)) {
    throw certsUnavailable();
  }
  return { freshnessSeconds: readFreshnessSeconds(response.headers), jwks: payload as JwksPayload };
}

function findMatchingJwk(jwks: JwksPayload, kid: string, alg: JwksAlgorithm): JwkEntry | undefined {
  return jwks.keys?.find((key) => {
    if (key.kid !== kid) {
      return false;
    }
    if (key.use !== undefined && key.use !== "sig") {
      return false;
    }
    if (key.alg !== undefined && key.alg !== alg) {
      return false;
    }
    if (alg === "RS256") {
      return key.kty === "RSA";
    }
    return key.kty === "EC" && (key.crv === undefined || key.crv === "P-256");
  });
}

async function importVerifyKey(jwk: JwkEntry, alg: JwksAlgorithm): Promise<CryptoKey> {
  const algorithm =
    alg === "RS256" ? { hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" } : { name: "ECDSA", namedCurve: "P-256" };
  try {
    return await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
  } catch (error) {
    throw jwksAuthError("Unknown JWT signing key", "jwks_unknown_kid", error);
  }
}

function decodeJsonObject(segment: string): Record<string, unknown> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(base64UrlDecodeString(segment));
  } catch (error) {
    throw jwksAuthError("Malformed JWT", "jwks_token_malformed", error);
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw jwksAuthError("Malformed JWT", "jwks_token_malformed");
  }
  return decoded as Record<string, unknown>;
}

/**
 * In-memory remote JWKS cache for a Worker isolate. Keys are reused until `Cache-Control: max-age` or `ttlSeconds`
 * expires, whichever comes first. Unknown `kid` values trigger at most one refetch per `refreshCooldownSeconds` so
 * key rotation works immediately without letting forged `kid` headers amplify outbound fetches. Concurrent misses
 * share one fetch, and failed fetches or bad JWK imports are never cached.
 */
export function createJwksCache(options: JwksCacheOptions): JwksCache {
  const jwksUrl = validateJwksUrl(options.jwksUrl, options.allowHttp === true);
  const ttlMs = resolveNonNegativeSeconds(options.ttlSeconds, DEFAULT_JWKS_TTL_SECONDS, "ttlSeconds") * 1000;
  const cooldownMs =
    resolveNonNegativeSeconds(
      options.refreshCooldownSeconds,
      DEFAULT_JWKS_REFRESH_COOLDOWN_SECONDS,
      "refreshCooldownSeconds",
    ) * 1000;
  const timeoutMs = options.timeoutMs ?? DEFAULT_JWKS_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError("createJwksCache timeoutMs must be a positive integer");
  }
  const now = options.now ?? (() => Date.now());
  const defaultFetcher: typeof globalThis.fetch = options.fetcher ?? ((input, init) => globalThis.fetch(input, init));

  let entry: JwksCacheEntry | undefined;
  let inflight: Promise<JwksCacheEntry> | undefined;

  const refresh = (fetcher: typeof globalThis.fetch): Promise<JwksCacheEntry> => {
    if (inflight) {
      return inflight;
    }
    const request = loadJwks(jwksUrl, fetcher, timeoutMs)
      .then(({ freshnessSeconds, jwks }) => {
        const fetchedAt = now();
        const lifetimeMs = freshnessSeconds === undefined ? ttlMs : Math.min(ttlMs, freshnessSeconds * 1000);
        entry = { expiresAt: fetchedAt + lifetimeMs, fetchedAt, imported: new Map(), jwks };
        return entry;
      })
      .finally(() => {
        inflight = undefined;
      });
    inflight = request;
    return request;
  };

  return {
    getSigningKey: async ({ alg, fetcher = defaultFetcher, kid }) => {
      let current = entry && now() < entry.expiresAt ? entry : await refresh(fetcher);
      let jwk = findMatchingJwk(current.jwks, kid, alg);
      if (!jwk && now() - current.fetchedAt >= cooldownMs) {
        current = await refresh(fetcher);
        jwk = findMatchingJwk(current.jwks, kid, alg);
      }
      if (!jwk) {
        return;
      }
      const cacheKey = `${alg}:${kid}`;
      let key = current.imported.get(cacheKey);
      if (!key) {
        key = importVerifyKey(jwk, alg);
        current.imported.set(cacheKey, key);
        const importedMap = current.imported;
        key.catch(() => {
          importedMap.delete(cacheKey);
        });
      }
      return key;
    },
  };
}

function toStringSet(value: string | readonly string[], label: string): Set<string> {
  const list = typeof value === "string" ? [value] : value;
  if (list.length === 0 || !list.every((item) => typeof item === "string" && item.length > 0)) {
    throw new TypeError(`verifyJwksJwt requires a non-empty ${label}`);
  }
  return new Set(list);
}

function readTokenAudiences(aud: unknown): string[] {
  if (typeof aud === "string" && aud.length > 0) {
    return [aud];
  }
  if (Array.isArray(aud)) {
    return aud.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  }
  return [];
}

function resolveClockSkew(value: number | undefined): number {
  const seconds = value ?? DEFAULT_CLOCK_SKEW_SECONDS;
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_CLOCK_SKEW_SECONDS) {
    throw new RangeError(`verifyJwksJwt clockSkewSeconds must be between 0 and ${MAX_CLOCK_SKEW_SECONDS}`);
  }
  return seconds;
}

/**
 * Verifies a compact RS256 or ES256 JWT against a remote JWKS and checks `iss`, `aud`, `exp`, `nbf`, and optional
 * `maxTokenAgeSeconds`. Pass a `jwksCache` from `createJwksCache` on hot paths so signing keys are reused across
 * requests in an isolate.
 */
export async function verifyJwksJwt(options: VerifyJwksJwtOptions): Promise<VerifiedJwksJwt> {
  const allowedIssuers = toStringSet(options.issuer, "issuer");
  const allowedAudiences = toStringSet(options.audience, "audience");
  const allowedAlgorithms = new Set<JwksAlgorithm>(options.algorithms ?? ["RS256"]);
  if (allowedAlgorithms.size === 0) {
    throw new TypeError("verifyJwksJwt requires at least one allowed algorithm");
  }
  if (!options.jwksCache && !options.jwksUrl) {
    throw new TypeError("verifyJwksJwt requires either jwksCache or jwksUrl");
  }
  const skewSeconds = resolveClockSkew(options.clockSkewSeconds);
  if (
    options.maxTokenAgeSeconds !== undefined &&
    (!Number.isFinite(options.maxTokenAgeSeconds) || options.maxTokenAgeSeconds <= 0)
  ) {
    throw new RangeError("verifyJwksJwt maxTokenAgeSeconds must be a positive finite number");
  }

  const token = typeof options.token === "string" ? options.token : "";
  if (!token || token.length > MAX_JWT_LENGTH) {
    throw jwksAuthError("Malformed JWT", "jwks_token_malformed");
  }
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw jwksAuthError("Malformed JWT", "jwks_token_malformed");
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = decodeJsonObject(headerPart);
  const alg = header.alg;
  const kid = header.kid;
  if ((alg !== "RS256" && alg !== "ES256") || !allowedAlgorithms.has(alg) || typeof kid !== "string" || !kid) {
    throw jwksAuthError("Unsupported JWT algorithm or key identifier", "jwks_token_alg");
  }

  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = new Uint8Array(base64UrlDecode(signaturePart));
  } catch (error) {
    throw jwksAuthError("Malformed JWT", "jwks_token_malformed", error);
  }

  const fetcher: typeof globalThis.fetch = options.fetcher ?? ((input, init) => globalThis.fetch(input, init));
  let cryptoKey: CryptoKey | undefined;
  if (options.jwksCache) {
    cryptoKey = await options.jwksCache.getSigningKey({ alg, ...(options.fetcher ? { fetcher } : {}), kid });
  } else if (options.jwksUrl) {
    const validatedUrl = validateJwksUrl(options.jwksUrl, false);
    const jwk = findMatchingJwk((await loadJwks(validatedUrl, fetcher, DEFAULT_JWKS_TIMEOUT_MS)).jwks, kid, alg);
    if (jwk) {
      cryptoKey = await importVerifyKey(jwk, alg);
    }
  }
  if (!cryptoKey) {
    throw jwksAuthError("Unknown JWT signing key", "jwks_unknown_kid");
  }

  const verifyAlgorithm = alg === "RS256" ? "RSASSA-PKCS1-v1_5" : { hash: "SHA-256", name: "ECDSA" };
  const verified = await crypto.subtle.verify(
    verifyAlgorithm,
    cryptoKey,
    signature,
    new Uint8Array(encoder.encode(`${headerPart}.${payloadPart}`)),
  );
  if (!verified) {
    throw jwksAuthError("Invalid JWT signature", "jwks_invalid_signature");
  }

  const claims = decodeJsonObject(payloadPart);
  const nowSeconds = Math.floor((options.now ?? (() => Date.now()))() / 1000);
  if (typeof claims.iss !== "string" || !allowedIssuers.has(claims.iss)) {
    throw jwksAuthError("Invalid JWT issuer", "jwks_invalid_issuer");
  }
  const tokenAudiences = readTokenAudiences(claims.aud);
  if (!tokenAudiences.some((entry) => allowedAudiences.has(entry))) {
    throw jwksAuthError("Invalid JWT audience", "jwks_invalid_audience");
  }
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp + skewSeconds <= nowSeconds) {
    throw jwksAuthError("Expired JWT", "jwks_token_expired");
  }
  if (
    claims.nbf !== undefined &&
    (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf) || claims.nbf - skewSeconds > nowSeconds)
  ) {
    throw jwksAuthError("JWT is not valid yet", "jwks_token_not_yet_valid");
  }
  if (
    claims.iat !== undefined &&
    (typeof claims.iat !== "number" || !Number.isFinite(claims.iat) || claims.iat - skewSeconds > nowSeconds)
  ) {
    throw jwksAuthError("JWT is not valid yet", "jwks_token_not_yet_valid");
  }
  if (options.maxTokenAgeSeconds !== undefined) {
    if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) {
      throw jwksAuthError("JWT is missing an iat claim", "jwks_token_malformed");
    }
    if (nowSeconds - claims.iat > options.maxTokenAgeSeconds + skewSeconds) {
      throw jwksAuthError("JWT exceeded maximum age", "jwks_token_too_old");
    }
  }

  return { claims, header: { ...header, alg, kid } };
}
