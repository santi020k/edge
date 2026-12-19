import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFetchMock, createTestClock } from "@santi020k/edge-testing";
import {
  createApnsTokenGenerator,
  sendApnsNotification,
  verifyAppStoreSignedTransaction,
} from "../../src/apple/index.js";
import { base64UrlEncode } from "../../src/core/index.js";

async function exportPkcs8Pem(privateKey: CryptoKey): Promise<string> {
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey));
  let binary = "";
  for (const byte of der) binary += String.fromCharCode(byte);
  const b64 = btoa(binary);
  return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
}

describe("../../src/apple/index.js", () => {
  it("verifies StoreKit 2 ES256 JWS transactions and enforces bundle, revocation, and expiry", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const clock = createTestClock(1_700_000_000_000);

    const sign = async (payload: Record<string, unknown>) => {
      const header = base64UrlEncode(JSON.stringify({ alg: "ES256" }));
      const body = base64UrlEncode(JSON.stringify(payload));
      const sig = await crypto.subtle.sign(
        { hash: "SHA-256", name: "ECDSA" },
        pair.privateKey,
        new TextEncoder().encode(`${header}.${body}`),
      );
      return `${header}.${body}.${base64UrlEncode(new Uint8Array(sig))}`;
    };

    const validJws = await sign({
      bundleId: "com.santi020k.postlens",
      environment: "Production",
      expiresDate: clock.now() + 86_400_000,
      originalTransactionId: "orig-1",
      productId: "pro.yearly",
      transactionId: "tx-1",
    });

    const verified = await verifyAppStoreSignedTransaction({
      expectedBundleId: "com.santi020k.postlens",
      expectedEnvironment: "Production",
      jws: validJws,
      now: () => clock.now(),
      trustedPublicKey: pair.publicKey,
    });
    assert.equal(verified.productId, "pro.yearly");

    const revokedJws = await sign({
      bundleId: "com.santi020k.postlens",
      environment: "Production",
      originalTransactionId: "orig-1",
      productId: "pro.yearly",
      revocationDate: clock.now() - 1000,
      transactionId: "tx-2",
    });

    await assert.rejects(() =>
      verifyAppStoreSignedTransaction({
        expectedBundleId: "com.santi020k.postlens",
        jws: revokedJws,
        now: () => clock.now(),
        trustedPublicKey: pair.publicKey,
      }),
    );
  });

  it("signs cached APNs JWTs and classifies APNs delivery responses", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const pem = await exportPkcs8Pem(pair.privateKey);
    const clock = createTestClock(1_700_000_000_000);

    const generator = createApnsTokenGenerator({
      keyId: "KEY1234567",
      now: () => clock.now(),
      privateKeyPem: pem,
      teamId: "TEAM123456",
      ttlSeconds: 1800,
    });

    const firstToken = await generator.getToken();
    const secondToken = await generator.getToken();
    assert.equal(firstToken, secondToken);

    clock.advance(1_801_000);
    const refreshedToken = await generator.getToken();
    assert.notEqual(refreshedToken, firstToken);

    const deviceToken = "a".repeat(64);
    const okMock = createFetchMock(() => new Response(null, { headers: { "apns-id": "apns-1" }, status: 200 }));
    const delivered = await sendApnsNotification({
      deviceToken,
      fetcher: okMock.fetch,
      payload: { aps: { alert: "Ready" } },
      token: refreshedToken,
      topic: "com.santi020k.postlens",
    });
    assert.deepEqual(delivered, { apnsId: "apns-1", status: "delivered" });

    const goneMock = createFetchMock(() => Response.json({ reason: "Unregistered" }, { status: 410 }));
    const gone = await sendApnsNotification({
      deviceToken,
      fetcher: goneMock.fetch,
      payload: { aps: { alert: "Ready" } },
      sandbox: true,
      token: refreshedToken,
      topic: "com.santi020k.postlens",
    });
    assert.equal(gone.status, "invalid_token");
  });
});
