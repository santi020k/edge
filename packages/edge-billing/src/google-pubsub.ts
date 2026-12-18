import { base64UrlDecode, base64UrlDecodeString, EdgeError } from "@santi020k/edge-core";

/** Google's OAuth 2.0 signing keys, which also sign the OIDC tokens Pub/Sub attaches to push requests. */
const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const DEFAULT_CLOCK_SKEW_SECONDS = 60;
const MAX_CLOCK_SKEW_SECONDS = 300;
const DEFAULT_JWKS_TTL_SECONDS = 3600;
const DEFAULT_JWKS_REFRESH_COOLDOWN_SECONDS = 30;

const encoder = new TextEncoder();

/** Verified claims of the OIDC token on a Pub/Sub push request. `email_verified` was `true`. */
export interface GooglePubSubPushClaims {
  aud: string;
  email: string;
  exp: number;
  iat: number;
  iss: string;
  sub: string;
}

export interface GooglePubSubPushVerifyOptions {
  /**
   * The audience set on the push subscription's authentication. When the subscription sets none, Pub/Sub uses the
   * push endpoint URL. Compared exactly (case-sensitive).
   */
  audience: string;
  /** Allowed clock difference for `exp`, `iat` and `nbf`, from 0 to 300 seconds. Defaults to 60. */
  clockSkewSeconds?: number;
  fetcher?: typeof globalThis.fetch;
  /** Reuses Google's signing keys across calls. Without it, every call fetches the JWKS. */
  jwksCache?: GoogleJwksCache;
  now?: () => number;
  /** The push request, for example `context.req.raw` in Hono. Only its `Authorization` header is read. */
  request: Pick<Request, "headers">;
  /** The service account the push subscription authenticates as. Compared exactly with the token's `email`. */
  serviceAccountEmail: string;
}

interface JwkWithKid extends JsonWebKey {
  kid?: string;
  use?: string;
}

interface JwksPayload {
  keys?: JwkWithKid[];
}

interface LoadedJwks {
  /** Seconds the response may be reused according to its `Cache-Control`, when it says. */
  freshnessSeconds: number | undefined;
  jwks: JwksPayload;
}

function pushAuthError(message: string, code: string, cause?: unknown): EdgeError {
  return new EdgeError(message, { cause, code, status: 401 });
}

function malformedToken(cause?: unknown): EdgeError {
  return pushAuthError("Malformed Pub/Sub push token", "google_pubsub_token_malformed", cause);
}

function unknownSigningKey(cause?: unknown): EdgeError {
  return pushAuthError("Unknown Pub/Sub push signing key", "google_pubsub_unknown_kid", cause);
}

function certsUnavailable(cause?: unknown): EdgeError {
  return new EdgeError("Unable to load Google signing keys", {
    cause,
    code: "google_certs_unavailable",
    status: 503,
  });
}

function decodeJsonSegment(segment: string): Record<string, unknown> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(base64UrlDecodeString(segment));
  } catch (error) {
    throw malformedToken(error);
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw malformedToken();
  }
  return decoded as Record<string, unknown>;
}

/**
 * Reads how long a response may be reused from `Cache-Control` (`max-age` minus `Age`). `no-store` and `no-cache`
 * mean zero. Returns `undefined` when the header sets no usable lifetime.
 */
function readFreshnessSeconds(headers: Headers): number | undefined {
  const cacheControl = headers.get("Cache-Control");
  if (!cacheControl) {
    return;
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
    return;
  }
  const ageHeader = headers.get("Age")?.trim() ?? "";
  const age = /^\d{1,10}$/u.test(ageHeader) ? Number(ageHeader) : 0;
  return Math.max(0, maxAge - age);
}

async function loadGoogleJwks(fetcher: typeof globalThis.fetch): Promise<LoadedJwks> {
  let response: Response;
  try {
    response = await fetcher(GOOGLE_CERTS_URL, { headers: { Accept: "application/json" } });
  } catch (error) {
    throw certsUnavailable(error);
  }
  if (!response.ok) {
    throw certsUnavailable();
  }
  let jwks: unknown;
  try {
    jwks = await response.json();
  } catch (error) {
    throw certsUnavailable(error);
  }
  if (!jwks || typeof jwks !== "object" || !Array.isArray((jwks as JwksPayload).keys)) {
    throw certsUnavailable();
  }
  return { freshnessSeconds: readFreshnessSeconds(response.headers), jwks: jwks as JwksPayload };
}

function findRsaJwk(jwks: JwksPayload, kid: string): JwkWithKid | undefined {
  return jwks.keys?.find(
    (key) =>
      key.kid === kid &&
      key.kty === "RSA" &&
      (key.alg === undefined || key.alg === "RS256") &&
      (key.use === undefined || key.use === "sig"),
  );
}

async function importRsaVerifyKey(jwk: JwkWithKid): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey("jwk", jwk, { hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" }, false, ["verify"]);
  } catch (error) {
    throw unknownSigningKey(error);
  }
}

export interface GoogleJwksCacheOptions {
  now?: () => number;
  /** Minimum gap between repeat fetches caused by an unknown `kid` (key rotation). Defaults to 30 seconds. */
  refreshCooldownSeconds?: number;
  /**
   * Longest time a fetched JWKS is reused. Defaults to 3600 seconds. A shorter `Cache-Control: max-age` on Google's
   * response wins, so keys are never kept longer than Google allows.
   */
  ttlSeconds?: number;
}

export interface GoogleJwksCache {
  /** Resolves the RSA verify key for `kid`, or `undefined` when Google does not publish it. */
  getSigningKey: (input: { fetcher: typeof globalThis.fetch; kid: string }) => Promise<CryptoKey | undefined>;
}

interface JwksCacheEntry {
  expiresAt: number;
  fetchedAt: number;
  imported: Map<string, Promise<CryptoKey>>;
  jwks: JwksPayload;
}

function resolveSeconds(value: number | undefined, fallback: number, name: string): number {
  const seconds = value ?? fallback;
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError(`createGoogleJwksCache ${name} must be a non-negative finite number`);
  }
  return seconds;
}

/**
 * In-memory cache of Google's OAuth 2.0 signing keys for a Worker isolate. Keys are reused until the response's
 * `Cache-Control` max-age or `ttlSeconds` runs out, whichever comes first. A token signed with an unknown `kid`
 * triggers at most one refetch per `refreshCooldownSeconds`, so rotated keys are picked up quickly while forged `kid`
 * values cannot turn every request into a certs fetch. Concurrent misses share one request, and failed fetches are
 * never cached (they surface as `google_certs_unavailable`).
 */
export function createGoogleJwksCache(options: GoogleJwksCacheOptions = {}): GoogleJwksCache {
  const ttlMs = resolveSeconds(options.ttlSeconds, DEFAULT_JWKS_TTL_SECONDS, "ttlSeconds") * 1000;
  const cooldownMs =
    resolveSeconds(options.refreshCooldownSeconds, DEFAULT_JWKS_REFRESH_COOLDOWN_SECONDS, "refreshCooldownSeconds") *
    1000;
  const now = options.now ?? (() => Date.now());
  let entry: JwksCacheEntry | undefined;
  let inflight: Promise<JwksCacheEntry> | undefined;

  const refresh = (fetcher: typeof globalThis.fetch): Promise<JwksCacheEntry> => {
    if (inflight) {
      return inflight;
    }
    const request = loadGoogleJwks(fetcher)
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
    getSigningKey: async ({ fetcher, kid }) => {
      let current = entry && now() < entry.expiresAt ? entry : await refresh(fetcher);
      let jwk = findRsaJwk(current.jwks, kid);
      if (!jwk && now() - current.fetchedAt >= cooldownMs) {
        current = await refresh(fetcher);
        jwk = findRsaJwk(current.jwks, kid);
      }
      if (!jwk) {
        return;
      }
      const { imported } = current;
      let key = imported.get(kid);
      if (!key) {
        key = importRsaVerifyKey(jwk);
        imported.set(kid, key);
        // A JWK that cannot be imported stays an unknown key; drop it so the rejection is not memoized forever.
        key.catch(() => imported.delete(kid));
      }
      return key;
    },
  };
}

async function resolveSigningKey(options: GooglePubSubPushVerifyOptions, kid: string): Promise<CryptoKey> {
  const fetcher = options.fetcher ?? globalThis.fetch;
  if (options.jwksCache) {
    const cached = await options.jwksCache.getSigningKey({ fetcher, kid });
    if (!cached) {
      throw unknownSigningKey();
    }
    return cached;
  }
  const jwk = findRsaJwk((await loadGoogleJwks(fetcher)).jwks, kid);
  if (!jwk) {
    throw unknownSigningKey();
  }
  return importRsaVerifyKey(jwk);
}

function resolveClockSkew(value: number | undefined): number {
  const seconds = value ?? DEFAULT_CLOCK_SKEW_SECONDS;
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_CLOCK_SKEW_SECONDS) {
    throw new RangeError(`clockSkewSeconds must be between 0 and ${MAX_CLOCK_SKEW_SECONDS}`);
  }
  return seconds;
}

function readBearerToken(header: string | null): string {
  const match = /^Bearer +(\S+)$/iu.exec(header?.trim() ?? "");
  if (!match?.[1]) {
    throw pushAuthError("Missing Pub/Sub push bearer token", "google_pubsub_token_missing");
  }
  return match[1];
}

/**
 * Authenticates a Pub/Sub push request: verifies the Google-signed OIDC token in `Authorization: Bearer` (RS256
 * against Google's JWKS) and enforces `iss`, `aud`, `email`, `email_verified`, `exp`, `iat` and `nbf`. Failures throw
 * `EdgeError` 401 (`google_pubsub_*`); a JWKS outage throws 503 `google_certs_unavailable`. Pass a `jwksCache` (see
 * `createGoogleJwksCache`) on hot paths.
 */
export async function verifyGooglePubSubPushRequest(
  options: GooglePubSubPushVerifyOptions,
): Promise<GooglePubSubPushClaims> {
  if (!options.audience || !options.serviceAccountEmail) {
    throw new TypeError("verifyGooglePubSubPushRequest requires a non-empty audience and serviceAccountEmail");
  }
  const skewSeconds = resolveClockSkew(options.clockSkewSeconds);
  const token = readBearerToken(options.request.headers.get("Authorization"));
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw malformedToken();
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = decodeJsonSegment(headerPart);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    throw pushAuthError("Unsupported Pub/Sub push token algorithm", "google_pubsub_token_alg");
  }
  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = new Uint8Array(base64UrlDecode(signaturePart));
  } catch (error) {
    throw malformedToken(error);
  }

  const key = await resolveSigningKey(options, header.kid);
  const verified = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    signature,
    encoder.encode(`${headerPart}.${payloadPart}`),
  );
  if (!verified) {
    throw pushAuthError("Invalid Pub/Sub push token signature", "google_pubsub_invalid_signature");
  }

  const claims = decodeJsonSegment(payloadPart);
  const nowSeconds = Math.floor((options.now ?? (() => Date.now()))() / 1000);
  if (typeof claims.iss !== "string" || !GOOGLE_ISSUERS.has(claims.iss)) {
    throw pushAuthError("Invalid Pub/Sub push token issuer", "google_pubsub_invalid_issuer");
  }
  // Pub/Sub sends a single audience string; arrays are not supported.
  if (typeof claims.aud !== "string" || claims.aud !== options.audience) {
    throw pushAuthError("Invalid Pub/Sub push token audience", "google_pubsub_invalid_audience");
  }
  if (typeof claims.email !== "string" || claims.email !== options.serviceAccountEmail) {
    throw pushAuthError("Unexpected Pub/Sub push service account", "google_pubsub_invalid_email");
  }
  if (claims.email_verified !== true) {
    throw pushAuthError("Pub/Sub push service account email is not verified", "google_pubsub_email_unverified");
  }
  if (typeof claims.exp !== "number" || claims.exp + skewSeconds <= nowSeconds) {
    throw pushAuthError("Expired Pub/Sub push token", "google_pubsub_token_expired");
  }
  if (
    typeof claims.iat !== "number" ||
    claims.iat - skewSeconds > nowSeconds ||
    (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf - skewSeconds > nowSeconds))
  ) {
    throw pushAuthError("Pub/Sub push token is not valid yet", "google_pubsub_token_not_yet_valid");
  }
  if (typeof claims.sub !== "string" || !claims.sub) {
    throw malformedToken();
  }

  return {
    aud: claims.aud,
    email: claims.email,
    exp: claims.exp,
    iat: claims.iat,
    iss: claims.iss,
    sub: claims.sub,
  };
}
