import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFetchMock, createTestClock } from "@santi020k/edge-testing";
import {
  createAppleIdJwksCache,
  createAppStoreConnectTokenGenerator,
  verifyAppleIdentityToken,
} from "../../src/apple/index.js";
import { base64UrlDecodeString, base64UrlEncode, EdgeError, sha256Hex } from "../../src/core/index.js";

async function generateEs256PrivateKeyPem(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  let binary = "";
  for (const byte of der) {
    binary += String.fromCharCode(byte);
  }
  const base64 = btoa(binary);
  const lines = base64.match(/.{1,64}/gu) ?? [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----`;
}

async function rejectsWith(promise: Promise<unknown>, code: string, status: number): Promise<EdgeError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof EdgeError, `expected EdgeError ${code}, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected EdgeError ${code}`);
}

async function generateAppleIdKey(kid: string) {
  const pair = await crypto.subtle.generateKey(
    { hash: "SHA-256", modulusLength: 2048, name: "RSASSA-PKCS1-v1_5", publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  );
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), alg: "RS256", kid, use: "sig" };
  const sign = async (claims: Record<string, unknown>) => {
    const header = base64UrlEncode(JSON.stringify({ alg: "RS256", kid }));
    const payload = base64UrlEncode(JSON.stringify(claims));
    const input = `${header}.${payload}`;
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(input));
    return `${input}.${base64UrlEncode(new Uint8Array(sig))}`;
  };
  return { publicJwk, sign };
}

describe("@santi020k/edge/apple App Store Connect token generator", () => {
  it("signs, caches, and refreshes ES256 tokens for App Store Connect API (including escaped newline PEMs)", async () => {
    const privateKeyPem = await generateEs256PrivateKeyPem();
    const clock = createTestClock(Date.UTC(2026, 6, 1, 12, 0, 0));
    const singleLinePem = privateKeyPem.replaceAll("\n", "\\n");

    const generator = createAppStoreConnectTokenGenerator({
      issuerId: "issuer-123",
      keyId: "KEY1234567",
      now: clock.now,
      privateKeyPem: singleLinePem,
      scope: ["GET /v1/apps", "GET /v1/analyticsReportRequests"],
      ttlSeconds: 900,
    });

    const [first, second] = await Promise.all([generator.getToken(), generator.getToken()]);
    assert.equal(first, second);

    const [headerPart, payloadPart, sigPart] = first.split(".") as [string, string, string];
    const header = JSON.parse(base64UrlDecodeString(headerPart)) as Record<string, unknown>;
    const payload = JSON.parse(base64UrlDecodeString(payloadPart)) as Record<string, unknown>;
    assert.deepEqual(header, { alg: "ES256", kid: "KEY1234567", typ: "JWT" });
    assert.equal(payload.iss, "issuer-123");
    assert.equal(payload.aud, "appstoreconnect-v1");
    assert.equal(payload.bid, undefined);
    assert.deepEqual(payload.scope, ["GET /v1/apps", "GET /v1/analyticsReportRequests"]);
    assert.equal(Number(payload.exp) - Number(payload.iat), 900);
    assert.ok(sigPart.length > 0);

    // Still cached before the 60-second refresh margin.
    clock.advance(839_000);
    assert.equal(await generator.getToken(), first);

    // Refreshes once within the margin.
    clock.advance(2_000);
    const refreshed = await generator.getToken();
    assert.notEqual(refreshed, first);
  });

  it("enforces Apple's 20-minute ASC limit vs 60-minute StoreKit limit when bundleId is set", async () => {
    const privateKeyPem = await generateEs256PrivateKeyPem();
    assert.throws(
      () =>
        createAppStoreConnectTokenGenerator({
          issuerId: "issuer-123",
          keyId: "KEY1234567",
          privateKeyPem,
          ttlSeconds: 1201,
        }),
      RangeError,
    );

    const storeKitGenerator = createAppStoreConnectTokenGenerator({
      bundleId: "com.santi020k.app",
      issuerId: "issuer-123",
      keyId: "KEY1234567",
      privateKeyPem,
      ttlSeconds: 1800,
    });
    const token = await storeKitGenerator.getToken();
    const payload = JSON.parse(base64UrlDecodeString(token.split(".")[1] ?? "")) as Record<string, unknown>;
    assert.equal(payload.bid, "com.santi020k.app");
  });
});

describe("@santi020k/edge/apple Sign in with Apple identity verification", () => {
  it("verifies RS256 identity tokens against Apple JWKS with raw or pre-hashed nonces", async () => {
    const clock = createTestClock(Date.UTC(2026, 6, 1, 12, 0, 0));
    const nowSec = Math.floor(clock.now() / 1000);
    const key = await generateAppleIdKey("apple-kid-1");
    const mock = createFetchMock(
      () =>
        new Response(JSON.stringify({ keys: [key.publicJwk] }), {
          headers: { "Cache-Control": "public, max-age=3600", "Content-Type": "application/json" },
          status: 200,
        }),
    );

    const cache = createAppleIdJwksCache({ fetcher: mock.fetch, now: clock.now });
    const rawNonce = "client-nonce-abc123";
    const nonceHash = await sha256Hex(rawNonce);

    const token = await key.sign({
      aud: "com.santi020k.komori",
      auth_time: nowSec - 5,
      email: "user@privaterelay.appleid.com",
      email_verified: "true",
      exp: nowSec + 600,
      iat: nowSec,
      is_private_email: "true",
      iss: "https://appleid.apple.com",
      nonce: nonceHash,
      real_user_status: 2,
      sub: "001234.abcdef1234567890.0001",
    });

    const claims = await verifyAppleIdentityToken({
      clientId: ["com.santi020k.komori", "com.santi020k.komori.web"],
      expectedNonce: rawNonce,
      identityToken: token,
      jwksCache: cache,
      maxTokenAgeSeconds: 600,
      now: clock.now,
    });

    assert.equal(claims.sub, "001234.abcdef1234567890.0001");
    assert.equal(claims.aud, "com.santi020k.komori");
    assert.equal(claims.email, "user@privaterelay.appleid.com");
    assert.equal(claims.emailVerified, true);
    assert.equal(claims.isPrivateEmail, true);
    assert.equal(claims.realUserStatus, 2);
    assert.equal(claims.authTime, nowSec - 5);
    assert.equal(mock.calls.length, 1);

    // Pre-hashed nonce check works and reuses cached Apple JWKS.
    const claimsPreHashed = await verifyAppleIdentityToken({
      clientId: "com.santi020k.komori",
      expectedNonceHash: nonceHash,
      identityToken: token,
      jwksCache: cache,
      now: clock.now,
    });
    assert.equal(claimsPreHashed.sub, claims.sub);
    assert.equal(mock.calls.length, 1);

    // Wrong nonce fails with apple_id_invalid_nonce.
    await rejectsWith(
      verifyAppleIdentityToken({
        clientId: "com.santi020k.komori",
        expectedNonce: "wrong-nonce",
        identityToken: token,
        jwksCache: cache,
        now: clock.now,
      }),
      "apple_id_invalid_nonce",
      401,
    );

    // Wrong clientId fails with apple_id_invalid_audience.
    await rejectsWith(
      verifyAppleIdentityToken({
        clientId: "com.other.app",
        identityToken: token,
        jwksCache: cache,
        now: clock.now,
      }),
      "apple_id_invalid_audience",
      401,
    );

    // Passing both nonce options is rejected immediately.
    await assert.rejects(
      () =>
        verifyAppleIdentityToken({
          clientId: "com.santi020k.komori",
          expectedNonce: rawNonce,
          expectedNonceHash: nonceHash,
          identityToken: token,
          jwksCache: cache,
          now: clock.now,
        }),
      TypeError,
    );
  });

  it("maps JWKS outages to 503 apple_id_certs_unavailable and rejects missing or oversized subjects", async () => {
    const downMock = createFetchMock(() => new Response("down", { status: 503 }));
    const key = await generateAppleIdKey("apple-kid-2");
    const clock = createTestClock(Date.UTC(2026, 6, 1, 12, 0, 0));
    const nowSec = Math.floor(clock.now() / 1000);
    const token = await key.sign({
      aud: "com.santi020k.komori",
      exp: nowSec + 300,
      iat: nowSec,
      iss: "https://appleid.apple.com",
      sub: "x".repeat(256),
    });

    const downError = await rejectsWith(
      verifyAppleIdentityToken({
        clientId: "com.santi020k.komori",
        fetcher: downMock.fetch,
        identityToken: token,
        now: clock.now,
      }),
      "apple_id_certs_unavailable",
      503,
    );
    assert.equal(downError.code, "apple_id_certs_unavailable");

    const upMock = createFetchMock(
      () =>
        new Response(JSON.stringify({ keys: [key.publicJwk] }), {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
    );
    const subjectError = await rejectsWith(
      verifyAppleIdentityToken({
        clientId: "com.santi020k.komori",
        fetcher: upMock.fetch,
        identityToken: token,
        now: clock.now,
      }),
      "apple_id_missing_subject",
      401,
    );
    assert.equal(subjectError.code, "apple_id_missing_subject");
  });
});
