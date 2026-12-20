import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFetchMock, createTestClock } from "@santi020k/edge-testing";
import {
  createApnsTokenGenerator,
  decodeCompactJws,
  sendApnsNotification,
  verifyAppStoreSignedTransaction,
} from "../../src/apple/index.js";
import { base64UrlDecode, base64UrlEncode, EdgeError } from "../../src/core/index.js";

const encoder = new TextEncoder();
const clock = createTestClock(1_700_000_000_000);
const BUNDLE_ID = "com.santi020k.postlens";

const generateEcKeyPair = () =>
  crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);

async function signJws(privateKey: CryptoKey, payload: Record<string, unknown>, header: Record<string, unknown> = {}) {
  const headerPart = base64UrlEncode(
    JSON.stringify({ alg: "ES256", x5c: ["leaf", "intermediate", "root"], ...header }),
  );
  const payloadPart = base64UrlEncode(JSON.stringify(payload));
  const signature = await crypto.subtle.sign(
    { hash: "SHA-256", name: "ECDSA" },
    privateKey,
    encoder.encode(`${headerPart}.${payloadPart}`),
  );
  return `${headerPart}.${payloadPart}.${base64UrlEncode(new Uint8Array(signature))}`;
}

const transaction = (overrides: Record<string, unknown> = {}) => ({
  bundleId: BUNDLE_ID,
  environment: "Production",
  expiresDate: clock.now() + 60_000,
  originalTransactionId: "orig-1",
  productId: "pro.monthly",
  transactionId: "tx-1",
  ...overrides,
});

async function rejectsWithCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof EdgeError, `expected EdgeError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
}

describe("StoreKit 2 JWS verification", () => {
  it("rejects tampered payloads and signatures from an untrusted key even when x5c is present", async () => {
    const trusted = await generateEcKeyPair();
    const attacker = await generateEcKeyPair();
    const verify = (jws: string) =>
      verifyAppStoreSignedTransaction({
        expectedBundleId: BUNDLE_ID,
        jws,
        now: () => clock.now(),
        trustedPublicKey: trusted.publicKey,
      });

    const valid = await signJws(trusted.privateKey, transaction());
    assert.equal((await verify(valid)).transactionId, "tx-1");

    const [header, , signature] = valid.split(".");
    const forgedPayload = base64UrlEncode(JSON.stringify(transaction({ productId: "lifetime" })));
    await rejectsWithCode(verify(`${header}.${forgedPayload}.${signature}`), "apple_jws_signature");
    await rejectsWithCode(verify(await signJws(attacker.privateKey, transaction())), "apple_jws_signature");
  });

  it("rejects alg confusion, DER-encoded signatures, and malformed input with EdgeErrors", async () => {
    const pair = await generateEcKeyPair();
    const verify = (jws: string) =>
      verifyAppStoreSignedTransaction({ expectedBundleId: BUNDLE_ID, jws, trustedPublicKey: pair.publicKey });

    await rejectsWithCode(verify(await signJws(pair.privateKey, transaction(), { alg: "none" })), "apple_jws_alg");
    await rejectsWithCode(verify(await signJws(pair.privateKey, transaction(), { alg: "HS256" })), "apple_jws_alg");

    const valid = await signJws(pair.privateKey, transaction());
    const [header, payload] = valid.split(".");
    const derLike = base64UrlEncode(new Uint8Array(72));
    await rejectsWithCode(verify(`${header}.${payload}.${derLike}`), "apple_jws_signature");

    await rejectsWithCode(verify("a.b"), "apple_jws_malformed");
    await rejectsWithCode(verify("%%%.e30.AA"), "apple_jws_malformed");
    await rejectsWithCode(verify(`${base64UrlEncode("[]")}.e30.AA`), "apple_jws_malformed");
    assert.throws(() => decodeCompactJws(`${base64UrlEncode("{}")}.${base64UrlEncode("not json")}.AA`), EdgeError);
  });

  it("enforces bundle, environment, and expiry policy after the signature check", async () => {
    const pair = await generateEcKeyPair();
    const verify = async (payload: Record<string, unknown>, extra: { allowExpired?: boolean } = {}) =>
      verifyAppStoreSignedTransaction({
        expectedBundleId: BUNDLE_ID,
        expectedEnvironment: "Production",
        jws: await signJws(pair.privateKey, payload),
        now: () => clock.now(),
        trustedPublicKey: pair.publicKey,
        ...extra,
      });

    await rejectsWithCode(verify(transaction({ bundleId: "com.attacker.app" })), "apple_bundle_mismatch");
    await rejectsWithCode(verify(transaction({ environment: "Sandbox" })), "apple_environment_mismatch");
    await rejectsWithCode(verify(transaction({ expiresDate: clock.now() })), "apple_transaction_expired");
    assert.equal(
      (await verify(transaction({ expiresDate: clock.now() - 1 }), { allowExpired: true })).productId,
      "pro.monthly",
    );
    await rejectsWithCode(verify(transaction({ transactionId: 42 })), "apple_jws_payload");
    await rejectsWithCode(verify(transaction({ expiresDate: "invalid" }), { allowExpired: true }), "apple_jws_payload");
    await rejectsWithCode(verify(transaction({ revocationDate: null })), "apple_jws_payload");
    assert.equal((await verify(transaction({ expiresDate: undefined }))).expiresDate, undefined);
  });

  it("refuses verification keys that are not ECDSA P-256 public keys", async () => {
    const pair = await generateEcKeyPair();
    const hmacKey = await crypto.subtle.generateKey({ hash: "SHA-256", name: "HMAC" }, false, ["sign", "verify"]);
    const jws = await signJws(pair.privateKey, transaction());
    await assert.rejects(
      verifyAppStoreSignedTransaction({ expectedBundleId: BUNDLE_ID, jws, trustedPublicKey: hmacKey }),
      /ECDSA P-256/u,
    );
  });
});

describe("APNs provider tokens", () => {
  it("produces an ES256 JWT with a raw r||s signature that verifies with the matching public key", async () => {
    const pair = await generateEcKeyPair();
    const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
    const generator = createApnsTokenGenerator({
      keyId: "KEY1234567",
      now: () => clock.now(),
      privateKeyPem: pem,
      teamId: "TEAM123456",
    });

    const jwt = await generator.getToken();
    const decoded = decodeCompactJws<{ iat: number; iss: string }>(jwt);
    assert.deepEqual(decoded.header, { alg: "ES256", kid: "KEY1234567" });
    assert.deepEqual(decoded.payload, { iat: Math.floor(clock.now() / 1000), iss: "TEAM123456" });
    assert.equal(decoded.signature.length, 64);
    const valid = await crypto.subtle.verify(
      { hash: "SHA-256", name: "ECDSA" },
      pair.publicKey,
      new Uint8Array(base64UrlDecode(jwt.split(".")[2] ?? "")),
      encoder.encode(decoded.signingInput),
    );
    assert.equal(valid, true);
  });

  it("never refreshes more often than every 20 minutes, even when asked to", async () => {
    const pair = await generateEcKeyPair();
    const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
    const local = createTestClock(1_700_000_000_000);
    const generator = createApnsTokenGenerator({
      keyId: "KEY1234567",
      now: () => local.now(),
      privateKeyPem: pem,
      teamId: "TEAM123456",
      ttlSeconds: 60,
    });

    const first = await generator.getToken();
    local.advance(1_199_000);
    assert.equal(await generator.getToken(), first);
    local.advance(1_000);
    assert.notEqual(await generator.getToken(), first);
  });
});

describe("APNs delivery", () => {
  it("defaults background pushes to priority 5 and validates device tokens before any request", async () => {
    const mock = createFetchMock(() => new Response(null, { status: 200 }));
    await sendApnsNotification({
      deviceToken: "ab".repeat(32),
      fetcher: mock.fetch,
      payload: { aps: { "content-available": 1 } },
      pushType: "background",
      token: "jwt",
      topic: BUNDLE_ID,
    });
    assert.equal(mock.calls[0]?.headers["apns-priority"], "5");
    assert.equal(mock.calls[0]?.headers["apns-push-type"], "background");

    await assert.rejects(
      sendApnsNotification({
        deviceToken: "../../3/device/other",
        fetcher: mock.fetch,
        payload: {},
        token: "jwt",
        topic: BUNDLE_ID,
      }),
      EdgeError,
    );
    assert.equal(mock.calls.length, 1);
  });

  it("classifies retryable and rate-limited responses", async () => {
    const send = (status: number, reason: string) =>
      sendApnsNotification({
        deviceToken: "ab".repeat(32),
        fetcher: createFetchMock(() => Response.json({ reason }, { status })).fetch,
        payload: {},
        token: "jwt",
        topic: BUNDLE_ID,
      });
    assert.equal((await send(429, "TooManyRequests")).status, "rate_limited");
    assert.equal((await send(503, "ServiceUnavailable")).status, "retryable");
    assert.equal((await send(410, "Unregistered")).status, "invalid_token");
    // A wrong topic or environment returns these for every token, so they must not delete tokens.
    assert.equal((await send(400, "BadDeviceToken")).status, "rejected");
    assert.equal((await send(400, "DeviceTokenNotForTopic")).status, "rejected");
    assert.equal((await send(403, "ExpiredProviderToken")).status, "rejected");
  });
});
