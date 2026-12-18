import { base64UrlDecode, base64UrlDecodeString, EdgeError } from "@santi020k/edge-core";
import type { MiddlewareHandler } from "hono";

export interface CloudflareAccessClaims {
  aud: string[];
  email?: string;
  exp: number;
  iat: number;
  iss: string;
  sub: string;
}

export interface CloudflareAccessVerifyOptions {
  audience: string;
  fetcher?: typeof globalThis.fetch;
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

export async function verifyCloudflareAccessJwt(
  options: CloudflareAccessVerifyOptions,
): Promise<CloudflareAccessClaims> {
  const parts = options.token.split(".");
  if (parts.length !== 3) {
    throw new EdgeError("Malformed Access token", { code: "access_token_malformed", status: 401 });
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = JSON.parse(base64UrlDecodeString(headerPart)) as { alg?: string; kid?: string };
  if (header.alg !== "RS256" || !header.kid) {
    throw new EdgeError("Unsupported Access token algorithm", { code: "access_token_alg", status: 401 });
  }

  const issuer = normalizeTeamDomain(options.teamDomain);
  const fetcher = options.fetcher ?? globalThis.fetch;
  const certsResponse = await fetcher(`${issuer}/cdn-cgi/access/certs`);
  if (!certsResponse.ok) {
    throw new EdgeError("Unable to load Access certificates", { code: "access_certs_unavailable", status: 503 });
  }
  const jwks = (await certsResponse.json()) as JwksPayload;
  const matchedKey = jwks.keys?.find((key) => key.kid === header.kid);
  if (!matchedKey) {
    throw new EdgeError("Unknown Access signing key", { code: "access_unknown_kid", status: 401 });
  }

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    matchedKey,
    { hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" },
    false,
    ["verify"],
  );
  const signingInput = encoder.encode(`${headerPart}.${payloadPart}`);
  const signatureBytes = new Uint8Array(base64UrlDecode(signaturePart));
  const verified = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, signatureBytes, signingInput);
  if (!verified) {
    throw new EdgeError("Invalid Access token signature", { code: "access_invalid_signature", status: 401 });
  }

  const claims = JSON.parse(base64UrlDecodeString(payloadPart)) as Partial<CloudflareAccessClaims>;
  const nowSeconds = Math.floor((options.now ?? (() => Date.now()))() / 1000);
  let audiences: string[] = [];
  if (Array.isArray(claims.aud)) {
    audiences = claims.aud;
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
  if (typeof claims.sub !== "string" || !claims.sub) {
    throw new EdgeError("Missing Access subject", { code: "access_missing_subject", status: 401 });
  }

  return {
    aud: audiences,
    ...(typeof claims.email === "string" ? { email: claims.email } : {}),
    exp: claims.exp,
    iat: typeof claims.iat === "number" ? claims.iat : nowSeconds,
    iss: claims.iss,
    sub: claims.sub,
  };
}

export interface CloudflareAccessMiddlewareOptions {
  audience: string;
  fetcher?: typeof globalThis.fetch;
  now?: () => number;
  teamDomain: string;
}

export function createCloudflareAccessMiddleware(options: CloudflareAccessMiddlewareOptions): MiddlewareHandler {
  return async (context, next) => {
    const token = context.req.header("Cf-Access-Jwt-Assertion");
    if (!token) {
      throw new EdgeError("Missing Cloudflare Access assertion", { code: "access_missing_token", status: 401 });
    }
    const claims = await verifyCloudflareAccessJwt({
      audience: options.audience,
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      ...(options.now ? { now: options.now } : {}),
      teamDomain: options.teamDomain,
      token,
    });
    context.set("cloudflareAccessClaims", claims);
    await next();
  };
}
