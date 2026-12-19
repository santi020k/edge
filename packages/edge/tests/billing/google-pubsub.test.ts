import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFetchMock, createTestClock } from "@santi020k/edge-testing";
import { createGoogleJwksCache, verifyGooglePubSubPushRequest } from "../../src/billing/index.js";
import { base64UrlEncode, EdgeError, hmacSha256Base64Url } from "../../src/core/index.js";

const CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const audience = "https://billing.example.com/webhooks/google-play";
const serviceAccountEmail = "play-push@example-project.iam.gserviceaccount.com";
const clock = createTestClock(1_700_000_000_000);
const nowSec = Math.floor(clock.now() / 1000);
const encoder = new TextEncoder();

const edgeError =
  (code: string, status = 401) =>
  (error: unknown) => {
    assert.ok(error instanceof EdgeError, `expected EdgeError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return true;
  };

const pushRequest = (authorization?: string) =>
  new Request(audience, {
    headers: authorization === undefined ? {} : { Authorization: authorization },
    method: "POST",
  });

const createSigner = async (kid = "google-kid-1") => {
  const keyPair = await crypto.subtle.generateKey(
    { hash: "SHA-256", modulusLength: 2048, name: "RSASSA-PKCS1-v1_5", publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  );
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", keyPair.publicKey)), alg: "RS256", kid, use: "sig" };

  const sign = async (claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) => {
    const headerPart = base64UrlEncode(JSON.stringify({ alg: "RS256", kid, typ: "JWT", ...header }));
    const payloadPart = base64UrlEncode(
      JSON.stringify({
        aud: audience,
        azp: "113774264463038321964",
        email: serviceAccountEmail,
        email_verified: true,
        exp: nowSec + 3600,
        iat: nowSec,
        iss: "https://accounts.google.com",
        sub: "113774264463038321964",
        ...claims,
      }),
    );
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keyPair.privateKey,
      encoder.encode(`${headerPart}.${payloadPart}`),
    );
    return `${headerPart}.${payloadPart}.${base64UrlEncode(new Uint8Array(signature))}`;
  };

  return { publicJwk, sign };
};

const jwksResponse = (keys: unknown[], headers: Record<string, string> = {}) =>
  Response.json({ keys }, { headers: { "Cache-Control": "public, max-age=21600", ...headers } });

describe("verifyGooglePubSubPushRequest", () => {
  const setup = async () => {
    const signer = await createSigner();
    const jwks = createFetchMock(() => jwksResponse([signer.publicJwk]));
    const verify = (token: string | undefined, overrides: Record<string, unknown> = {}) =>
      verifyGooglePubSubPushRequest({
        audience,
        fetcher: jwks.fetch,
        now: () => clock.now(),
        request: pushRequest(token === undefined ? undefined : `Bearer ${token}`),
        serviceAccountEmail,
        ...overrides,
      });
    return { ...signer, jwks, verify };
  };

  it("accepts a Google-signed push token and returns its claims", async () => {
    const { jwks, sign, verify } = await setup();
    assert.deepEqual(await verify(await sign()), {
      aud: audience,
      email: serviceAccountEmail,
      exp: nowSec + 3600,
      iat: nowSec,
      iss: "https://accounts.google.com",
      sub: "113774264463038321964",
    });
    assert.equal(jwks.calls[0]?.url, CERTS_URL);
    // Both issuer spellings Google documents are accepted, and the scheme is case-insensitive.
    assert.equal((await verify(await sign({ iss: "accounts.google.com" }))).iss, "accounts.google.com");
    const claims = await verifyGooglePubSubPushRequest({
      audience,
      fetcher: jwks.fetch,
      now: () => clock.now(),
      request: pushRequest(`bearer ${await sign()}`),
      serviceAccountEmail,
    });
    assert.equal(claims.email, serviceAccountEmail);
  });

  it("rejects the wrong audience, issuer or service account and unverified emails", async () => {
    const { sign, verify } = await setup();
    await assert.rejects(
      verify(await sign({ aud: "https://evil.example.com" })),
      edgeError("google_pubsub_invalid_audience"),
    );
    await assert.rejects(verify(await sign({ aud: [audience] })), edgeError("google_pubsub_invalid_audience"));
    await assert.rejects(verify(await sign({ aud: `${audience}/` })), edgeError("google_pubsub_invalid_audience"));
    await assert.rejects(
      verify(await sign({ iss: "https://accounts.google.com.evil.example" })),
      edgeError("google_pubsub_invalid_issuer"),
    );
    await assert.rejects(verify(await sign({ iss: undefined })), edgeError("google_pubsub_invalid_issuer"));
    await assert.rejects(
      verify(await sign({ email: "attacker@other-project.iam.gserviceaccount.com" })),
      edgeError("google_pubsub_invalid_email"),
    );
    await assert.rejects(verify(await sign({ email: undefined })), edgeError("google_pubsub_invalid_email"));
    await assert.rejects(verify(await sign({ email_verified: false })), edgeError("google_pubsub_email_unverified"));
    await assert.rejects(verify(await sign({ email_verified: "true" })), edgeError("google_pubsub_email_unverified"));
    await assert.rejects(
      verify(await sign({ email_verified: undefined })),
      edgeError("google_pubsub_email_unverified"),
    );
  });

  it("enforces exp, iat and nbf with a bounded clock skew", async () => {
    const { sign, verify } = await setup();
    // The default skew is 60 seconds on either side.
    assert.equal((await verify(await sign({ exp: nowSec - 59 }))).exp, nowSec - 59);
    await assert.rejects(verify(await sign({ exp: nowSec - 60 })), edgeError("google_pubsub_token_expired"));
    await assert.rejects(verify(await sign({ exp: undefined })), edgeError("google_pubsub_token_expired"));
    await assert.rejects(verify(await sign({ exp: "9999999999" })), edgeError("google_pubsub_token_expired"));
    assert.equal((await verify(await sign({ iat: nowSec + 60 }))).iat, nowSec + 60);
    await assert.rejects(verify(await sign({ iat: nowSec + 61 })), edgeError("google_pubsub_token_not_yet_valid"));
    await assert.rejects(verify(await sign({ iat: undefined })), edgeError("google_pubsub_token_not_yet_valid"));
    await assert.rejects(verify(await sign({ nbf: nowSec + 120 })), edgeError("google_pubsub_token_not_yet_valid"));

    await assert.rejects(
      verify(await sign({ exp: nowSec - 1 }), { clockSkewSeconds: 0 }),
      edgeError("google_pubsub_token_expired"),
    );
    await assert.rejects(verify(await sign(), { clockSkewSeconds: 301 }), RangeError);
    await assert.rejects(verify(await sign(), { clockSkewSeconds: Number.NaN }), RangeError);
  });

  it("rejects alg none, HS256 key confusion, tampered tokens and foreign keys", async () => {
    const { publicJwk, sign, verify } = await setup();
    const token = await sign();
    const [headerPart, payloadPart, signaturePart = ""] = token.split(".");

    const forgedPayload = base64UrlEncode(
      JSON.stringify({
        aud: audience,
        email: serviceAccountEmail,
        email_verified: true,
        exp: nowSec + 3600,
        iat: nowSec,
        iss: "https://accounts.google.com",
        sub: "attacker",
      }),
    );
    const noneHeader = base64UrlEncode(JSON.stringify({ alg: "none", kid: "google-kid-1" }));
    await assert.rejects(verify(`${noneHeader}.${forgedPayload}.`), edgeError("google_pubsub_token_alg"));

    // Classic RS256 to HS256 confusion: an HMAC keyed with the published RSA modulus must never verify.
    const hsHeader = base64UrlEncode(JSON.stringify({ alg: "HS256", kid: "google-kid-1", typ: "JWT" }));
    const hsSignature = await hmacSha256Base64Url(String(publicJwk.n), `${hsHeader}.${forgedPayload}`);
    await assert.rejects(verify(`${hsHeader}.${forgedPayload}.${hsSignature}`), edgeError("google_pubsub_token_alg"));
    await assert.rejects(verify(await sign({}, { kid: undefined })), edgeError("google_pubsub_token_alg"));

    await assert.rejects(
      verify(`${headerPart}.${forgedPayload}.${signaturePart}`),
      edgeError("google_pubsub_invalid_signature"),
    );
    const flipped = `${signaturePart.slice(0, 10)}${signaturePart[10] === "A" ? "B" : "A"}${signaturePart.slice(11)}`;
    await assert.rejects(
      verify(`${headerPart}.${payloadPart}.${flipped}`),
      edgeError("google_pubsub_invalid_signature"),
    );

    const other = await createSigner();
    await assert.rejects(verify(await other.sign()), edgeError("google_pubsub_invalid_signature"));
    await assert.rejects(verify(await sign({}, { kid: "kid-unknown" })), edgeError("google_pubsub_unknown_kid"));
  });

  it("answers missing or malformed authorization with 401 and certs outages with 503", async () => {
    const { sign, verify } = await setup();
    await assert.rejects(verify(undefined), edgeError("google_pubsub_token_missing"));
    await assert.rejects(
      verifyGooglePubSubPushRequest({
        audience,
        request: pushRequest(`Basic ${btoa("user:pass")}`),
        serviceAccountEmail,
      }),
      edgeError("google_pubsub_token_missing"),
    );
    await assert.rejects(verify(""), edgeError("google_pubsub_token_missing"));
    await assert.rejects(verify("not-a-jwt"), edgeError("google_pubsub_token_malformed"));
    await assert.rejects(verify("%%%.e30.sig"), edgeError("google_pubsub_token_malformed"));
    await assert.rejects(verify(`${base64UrlEncode("[]")}.e30.c2ln`), edgeError("google_pubsub_token_malformed"));
    const token = await sign();
    await assert.rejects(
      verify(`${token.split(".").slice(0, 2).join(".")}.not+base64url`),
      edgeError("google_pubsub_token_malformed"),
    );
    await assert.rejects(verify(await sign({ sub: undefined })), edgeError("google_pubsub_token_malformed"));

    await assert.rejects(
      verify(token, { fetcher: () => Promise.reject(new TypeError("network down")) }),
      edgeError("google_certs_unavailable", 503),
    );
    await assert.rejects(
      verify(token, { fetcher: createFetchMock(() => new Response("down", { status: 502 })).fetch }),
      edgeError("google_certs_unavailable", 503),
    );
    await assert.rejects(
      verify(token, { fetcher: createFetchMock(() => Response.json({ keys: "nope" })).fetch }),
      edgeError("google_certs_unavailable", 503),
    );
  });

  it("requires an audience and a service account", async () => {
    const { sign } = await setup();
    const request = pushRequest(`Bearer ${await sign()}`);
    await assert.rejects(verifyGooglePubSubPushRequest({ audience: "", request, serviceAccountEmail }), TypeError);
    await assert.rejects(verifyGooglePubSubPushRequest({ audience, request, serviceAccountEmail: "" }), TypeError);
  });
});

describe("createGoogleJwksCache", () => {
  const verifyCached = (
    token: string,
    fetcher: typeof globalThis.fetch,
    jwksCache: ReturnType<typeof createGoogleJwksCache>,
  ) =>
    verifyGooglePubSubPushRequest({
      audience,
      fetcher,
      jwksCache,
      now: () => clock.now(),
      request: pushRequest(`Bearer ${token}`),
      serviceAccountEmail,
    });

  it("reuses keys for the Cache-Control max-age, minus Age, capped by ttlSeconds", async () => {
    const { publicJwk, sign } = await createSigner();
    const token = await sign();
    let headers: Record<string, string> = { "Cache-Control": "public, max-age=120, must-revalidate" };
    const jwks = createFetchMock(() => jwksResponse([publicJwk], headers));
    const cacheClock = createTestClock(clock.now());
    const cache = createGoogleJwksCache({ now: () => cacheClock.now(), ttlSeconds: 3600 });

    for (let index = 0; index < 3; index += 1) {
      await verifyCached(token, jwks.fetch, cache);
    }
    assert.equal(jwks.calls.length, 1);
    cacheClock.advance(119_999);
    await verifyCached(token, jwks.fetch, cache);
    assert.equal(jwks.calls.length, 1);
    cacheClock.advance(1);
    headers = { Age: "100", "Cache-Control": "public, max-age=120" };
    await verifyCached(token, jwks.fetch, cache);
    assert.equal(jwks.calls.length, 2);

    // Age 100 of max-age 120 leaves 20 seconds.
    cacheClock.advance(20_000);
    headers = { "Cache-Control": "public, max-age=86400" };
    await verifyCached(token, jwks.fetch, cache);
    assert.equal(jwks.calls.length, 3);

    // A max-age longer than ttlSeconds is capped.
    cacheClock.advance(3_599_999);
    await verifyCached(token, jwks.fetch, cache);
    assert.equal(jwks.calls.length, 3);
    cacheClock.advance(1);
    headers = { "Cache-Control": "no-store" };
    await verifyCached(token, jwks.fetch, cache);
    assert.equal(jwks.calls.length, 4);
    // no-store means every call fetches again.
    await verifyCached(token, jwks.fetch, cache);
    assert.equal(jwks.calls.length, 5);
  });

  it("falls back to ttlSeconds without a usable Cache-Control", async () => {
    const { publicJwk, sign } = await createSigner();
    const token = await sign();
    const jwks = createFetchMock(() => Response.json({ keys: [publicJwk] }));
    const cacheClock = createTestClock(clock.now());
    const cache = createGoogleJwksCache({ now: () => cacheClock.now(), ttlSeconds: 600 });
    await verifyCached(token, jwks.fetch, cache);
    cacheClock.advance(599_999);
    await verifyCached(token, jwks.fetch, cache);
    assert.equal(jwks.calls.length, 1);
    cacheClock.advance(1);
    await verifyCached(token, jwks.fetch, cache);
    assert.equal(jwks.calls.length, 2);
  });

  it("fetches again once for an unknown kid, then waits out the cooldown", async () => {
    const first = await createSigner("google-kid-1");
    const rotated = await createSigner("google-kid-2");
    let published = [first.publicJwk];
    const jwks = createFetchMock(() => jwksResponse(published));
    const cacheClock = createTestClock(clock.now());
    const cache = createGoogleJwksCache({ now: () => cacheClock.now(), refreshCooldownSeconds: 30 });

    await verifyCached(await first.sign(), jwks.fetch, cache);
    assert.equal(jwks.calls.length, 1);

    // Forged kids inside the cooldown never reach the certs endpoint.
    const forged = await first.sign({}, { kid: "kid-forged" });
    for (let index = 0; index < 3; index += 1) {
      await assert.rejects(verifyCached(forged, jwks.fetch, cache), edgeError("google_pubsub_unknown_kid"));
    }
    assert.equal(jwks.calls.length, 1);

    // After the cooldown, a token signed with a newly published key triggers exactly one refetch.
    published = [rotated.publicJwk];
    cacheClock.advance(30_000);
    const rotatedToken = await rotated.sign();
    assert.equal((await verifyCached(rotatedToken, jwks.fetch, cache)).email, serviceAccountEmail);
    assert.equal(jwks.calls.length, 2);
    await verifyCached(rotatedToken, jwks.fetch, cache);
    assert.equal(jwks.calls.length, 2);
    // The retired key is gone after the refresh, and the cooldown applies again.
    await assert.rejects(verifyCached(await first.sign(), jwks.fetch, cache), edgeError("google_pubsub_unknown_kid"));
    assert.equal(jwks.calls.length, 2);
  });

  it("ignores keys that are not RS256 signing keys", async () => {
    const { publicJwk, sign } = await createSigner();
    const jwks = createFetchMock(() =>
      jwksResponse([
        { ...publicJwk, use: "enc" },
        { ...publicJwk, alg: "RS512" },
      ]),
    );
    await assert.rejects(
      verifyCached(await sign(), jwks.fetch, createGoogleJwksCache({ now: () => clock.now() })),
      edgeError("google_pubsub_unknown_kid"),
    );
  });

  it("coalesces concurrent fetches and never caches a failed one", async () => {
    const { publicJwk, sign } = await createSigner();
    let fail = true;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const jwks = createFetchMock(async () => {
      await gate;
      return fail ? new Response("down", { status: 503 }) : jwksResponse([publicJwk]);
    });
    const cache = createGoogleJwksCache({ now: () => clock.now() });
    const token = await sign();

    const attempts = Array.from({ length: 4 }, () => verifyCached(token, jwks.fetch, cache));
    release?.();
    for (const attempt of attempts) {
      await assert.rejects(attempt, edgeError("google_certs_unavailable", 503));
    }
    assert.equal(jwks.calls.length, 1);

    fail = false;
    const recovered = await Promise.all(Array.from({ length: 3 }, () => verifyCached(token, jwks.fetch, cache)));
    assert.equal(recovered.length, 3);
    assert.equal(jwks.calls.length, 2);
  });

  it("rejects invalid cache settings", () => {
    assert.throws(() => createGoogleJwksCache({ ttlSeconds: Number.NaN }), RangeError);
    assert.throws(() => createGoogleJwksCache({ refreshCooldownSeconds: -1 }), RangeError);
  });
});
