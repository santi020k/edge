import { base64UrlDecode, base64UrlDecodeString, EdgeError } from "@santi020k/edge-core";
import type { MiddlewareHandler } from "hono";

export interface CloudflareAccessClaims {
  aud: string[];
  email?: string;
  exp: number;
  iat: number;
  iss: string;
  nbf?: number;
  sub: string;
}

export interface CloudflareAccessVerifyOptions {
  audience: string;
  fetcher?: typeof globalThis.fetch;
  /** Reuses fetched signing keys across calls. Without it, every call fetches the team JWKS. */
  jwksCache?: AccessJwksCache;
  now?: () => number;
  teamDomain: string;
  token: string;
}

interface JwkWithKid extends JsonWebKey {
  kid?: string;
}

interface JwksPayload {
  keys?: JwkWithKid[];
}

const encoder = new TextEncoder();

function normalizeTeamDomain(domain: string): string {
  const trimmed = domain.trim().replace(/\/+$/u, "");
  return trimmed.startsWith("https://") ? trimmed : `https://${trimmed}`;
}

function malformedToken(cause?: unknown): EdgeError {
  return new EdgeError("Malformed Access token", { cause, code: "access_token_malformed", status: 401 });
}

function certsUnavailable(cause?: unknown): EdgeError {
  return new EdgeError("Unable to load Access certificates", {
    cause,
    code: "access_certs_unavailable",
    status: 503,
  });
}

function decodeJsonSegment<T>(segment: string): Partial<T> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(base64UrlDecodeString(segment));
  } catch (error) {
    throw malformedToken(error);
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw malformedToken();
  }
  return decoded as Partial<T>;
}

function unknownSigningKey(cause?: unknown): EdgeError {
  return new EdgeError("Unknown Access signing key", { cause, code: "access_unknown_kid", status: 401 });
}

async function loadJwks(issuer: string, fetcher: typeof globalThis.fetch): Promise<JwksPayload> {
  let certsResponse: Response;
  try {
    certsResponse = await fetcher(`${issuer}/cdn-cgi/access/certs`);
  } catch (error) {
    throw certsUnavailable(error);
  }
  if (!certsResponse.ok) {
    throw certsUnavailable();
  }
  try {
    return (await certsResponse.json()) as JwksPayload;
  } catch (error) {
    throw certsUnavailable(error);
  }
}

function findRsaJwk(jwks: JwksPayload, kid: string): JwkWithKid | undefined {
  return Array.isArray(jwks.keys) ? jwks.keys.find((key) => key.kid === kid && key.kty === "RSA") : undefined;
}

async function importRsaVerifyKey(jwk: JwkWithKid): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey("jwk", jwk, { hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" }, false, ["verify"]);
  } catch (error) {
    throw unknownSigningKey(error);
  }
}

export interface AccessJwksCacheOptions {
  now?: () => number;
  /** Minimum gap between repeat fetches caused by an unknown `kid` (key rotation). Defaults to 30 seconds. */
  refreshCooldownSeconds?: number;
  /** How long a fetched JWKS is reused before it is fetched again. Defaults to 300 seconds. */
  ttlSeconds?: number;
}

export interface AccessJwksCache {
  /** Resolves the RSA verify key for `kid`, or `undefined` when the issuer does not publish it. */
  getSigningKey: (input: {
    fetcher: typeof globalThis.fetch;
    issuer: string;
    kid: string;
  }) => Promise<CryptoKey | undefined>;
}

interface JwksCacheEntry {
  fetchedAt: number;
  imported: Map<string, Promise<CryptoKey>>;
  jwks: JwksPayload;
}

const DEFAULT_JWKS_TTL_SECONDS = 300;
const DEFAULT_JWKS_REFRESH_COOLDOWN_SECONDS = 30;

function resolveSeconds(value: number | undefined, fallback: number, name: string): number {
  const seconds = value ?? fallback;
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError(`createAccessJwksCache ${name} must be a non-negative finite number`);
  }
  return seconds;
}

/**
 * In-memory JWKS cache for a Worker isolate. Keys are reused for `ttlSeconds`; a token signed with an unknown `kid`
 * triggers at most one refetch per `refreshCooldownSeconds`, so rotated keys are picked up quickly while forged `kid`
 * values cannot turn every request into a certs fetch. Concurrent misses share a single request, and failed fetches
 * are never cached (they surface as `access_certs_unavailable`).
 */
export function createAccessJwksCache(options: AccessJwksCacheOptions = {}): AccessJwksCache {
  const ttlMs = resolveSeconds(options.ttlSeconds, DEFAULT_JWKS_TTL_SECONDS, "ttlSeconds") * 1000;
  const cooldownMs =
    resolveSeconds(options.refreshCooldownSeconds, DEFAULT_JWKS_REFRESH_COOLDOWN_SECONDS, "refreshCooldownSeconds") *
    1000;
  const now = options.now ?? (() => Date.now());
  const entries = new Map<string, JwksCacheEntry>();
  const inflight = new Map<string, Promise<JwksCacheEntry>>();

  const refresh = (issuer: string, fetcher: typeof globalThis.fetch): Promise<JwksCacheEntry> => {
    const pending = inflight.get(issuer);
    if (pending !== undefined) {
      return pending;
    }
    const request = loadJwks(issuer, fetcher)
      .then((jwks) => {
        const entry: JwksCacheEntry = { fetchedAt: now(), imported: new Map(), jwks };
        entries.set(issuer, entry);
        return entry;
      })
      .finally(() => {
        inflight.delete(issuer);
      });
    inflight.set(issuer, request);
    return request;
  };

  return {
    getSigningKey: async ({ fetcher, issuer, kid }) => {
      let entry = entries.get(issuer);
      if (!entry || now() - entry.fetchedAt >= ttlMs) {
        entry = await refresh(issuer, fetcher);
      }
      let jwk = findRsaJwk(entry.jwks, kid);
      if (!jwk && now() - entry.fetchedAt >= cooldownMs) {
        entry = await refresh(issuer, fetcher);
        jwk = findRsaJwk(entry.jwks, kid);
      }
      if (!jwk) {
        return;
      }
      const { imported } = entry;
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

async function resolveSigningKey(
  options: CloudflareAccessVerifyOptions,
  issuer: string,
  kid: string,
): Promise<CryptoKey> {
  const fetcher = options.fetcher ?? globalThis.fetch;
  if (options.jwksCache) {
    const cached = await options.jwksCache.getSigningKey({ fetcher, issuer, kid });
    if (!cached) {
      throw unknownSigningKey();
    }
    return cached;
  }
  const jwk = findRsaJwk(await loadJwks(issuer, fetcher), kid);
  if (!jwk) {
    throw unknownSigningKey();
  }
  return importRsaVerifyKey(jwk);
}

/**
 * Verifies a Cloudflare Access application token (RS256) against the team JWKS and enforces `iss`, `aud`, `exp`,
 * and `nbf`. Pass a `jwksCache` (see `createAccessJwksCache`) on hot paths; without one, every call fetches the JWKS.
 */
export async function verifyCloudflareAccessJwt(
  options: CloudflareAccessVerifyOptions,
): Promise<CloudflareAccessClaims> {
  if (!options.audience || !options.teamDomain.trim()) {
    throw new Error("verifyCloudflareAccessJwt requires a non-empty audience and teamDomain");
  }
  const parts = options.token.split(".");
  if (parts.length !== 3) {
    throw malformedToken();
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = decodeJsonSegment<{ alg: string; kid: string }>(headerPart);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    throw new EdgeError("Unsupported Access token algorithm", { code: "access_token_alg", status: 401 });
  }
  let signatureBytes: Uint8Array<ArrayBuffer>;
  try {
    signatureBytes = new Uint8Array(base64UrlDecode(signaturePart));
  } catch (error) {
    throw malformedToken(error);
  }

  const issuer = normalizeTeamDomain(options.teamDomain);
  const cryptoKey = await resolveSigningKey(options, issuer, header.kid);
  const signingInput = encoder.encode(`${headerPart}.${payloadPart}`);
  const verified = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, signatureBytes, signingInput);
  if (!verified) {
    throw new EdgeError("Invalid Access token signature", { code: "access_invalid_signature", status: 401 });
  }

  const claims = decodeJsonSegment<CloudflareAccessClaims>(payloadPart);
  const nowSeconds = Math.floor((options.now ?? (() => Date.now()))() / 1000);
  let audiences: string[] = [];
  if (Array.isArray(claims.aud)) {
    audiences = claims.aud.filter((entry): entry is string => typeof entry === "string");
  } else if (typeof claims.aud === "string") {
    audiences = [claims.aud];
  }

  if (claims.iss !== issuer) {
    throw new EdgeError("Invalid Access issuer", { code: "access_invalid_issuer", status: 401 });
  }
  if (!audiences.includes(options.audience)) {
    throw new EdgeError("Invalid Access audience", { code: "access_invalid_audience", status: 401 });
  }
  if (typeof claims.exp !== "number" || claims.exp <= nowSeconds) {
    throw new EdgeError("Expired Access token", { code: "access_token_expired", status: 401 });
  }
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > nowSeconds)) {
    throw new EdgeError("Access token not yet valid", { code: "access_token_not_yet_valid", status: 401 });
  }
  if (typeof claims.sub !== "string" || !claims.sub) {
    throw new EdgeError("Missing Access subject", { code: "access_missing_subject", status: 401 });
  }

  return {
    aud: audiences,
    ...(typeof claims.email === "string" ? { email: claims.email } : {}),
    exp: claims.exp,
    iat: typeof claims.iat === "number" ? claims.iat : nowSeconds,
    iss: claims.iss,
    ...(typeof claims.nbf === "number" ? { nbf: claims.nbf } : {}),
    sub: claims.sub,
  };
}

export interface CloudflareAccessMiddlewareOptions {
  audience: string;
  fetcher?: typeof globalThis.fetch;
  /** Defaults to a per-middleware `createAccessJwksCache()`, so keys are reused across requests in an isolate. */
  jwksCache?: AccessJwksCache;
  now?: () => number;
  teamDomain: string;
}

export function createCloudflareAccessMiddleware(options: CloudflareAccessMiddlewareOptions): MiddlewareHandler {
  const jwksCache = options.jwksCache ?? createAccessJwksCache(options.now ? { now: options.now } : {});
  return async (context, next) => {
    const token = context.req.header("Cf-Access-Jwt-Assertion");
    if (!token) {
      throw new EdgeError("Missing Cloudflare Access assertion", { code: "access_missing_token", status: 401 });
    }
    const claims = await verifyCloudflareAccessJwt({
      audience: options.audience,
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      jwksCache,
      ...(options.now ? { now: options.now } : {}),
      teamDomain: options.teamDomain,
      token,
    });
    context.set("cloudflareAccessClaims", claims);
    await next();
  };
}
