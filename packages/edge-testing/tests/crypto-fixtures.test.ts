import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createEs256TestSigner,
  createFetchMock,
  createRs256TestSigner,
  createVapidTestKeyPair,
  createWebPushTestSubscription,
} from "../src/index.js";

describe("@santi020k/edge-testing crypto and push fixtures", () => {
  it("exports ES256 privateKeyPem alongside publicKey and JWS signing", async () => {
    const signer = await createEs256TestSigner();
    assert.ok(signer.privateKeyPem.startsWith("-----BEGIN PRIVATE KEY-----"));
    assert.ok(signer.privateKeyPem.endsWith("-----END PRIVATE KEY-----"));
    const jws = await signer.sign({ hello: "world" }, { kid: "k1" });
    assert.equal(jws.split(".").length, 3);
  });

  it("generates RS256 test signers with JWKS payload, privateKeyPem, and valid signatures", async () => {
    const signer = await createRs256TestSigner({ kid: "rsa-test-1" });
    assert.equal(signer.kid, "rsa-test-1");
    assert.equal(signer.jwks().keys[0].kid, "rsa-test-1");
    assert.equal(signer.jwks().keys[0].alg, "RS256");
    assert.ok(signer.privateKeyPem.startsWith("-----BEGIN PRIVATE KEY-----"));

    const token = await signer.sign({ aud: "app", sub: "u1" });
    const [headerPart, payloadPart, sigPart] = token.split(".") as [string, string, string];
    const sigBinary = atob(sigPart.replace(/-/gu, "+").replace(/_/gu, "/"));
    const sigBytes = Uint8Array.from(sigBinary, (char) => char.charCodeAt(0));
    const verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      signer.publicKey,
      sigBytes,
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    );
    assert.equal(verified, true);
  });

  it("generates valid P-256 VAPID keys, Web Push subscriptions, and captures raw bodyBytes in fetch mocks", async () => {
    const vapid = await createVapidTestKeyPair();
    assert.match(vapid.publicKey, /^[\w-]{87}$/u);
    assert.match(vapid.privateKey, /^[\w-]{43}$/u);

    const sub = await createWebPushTestSubscription();
    assert.ok(sub.endpoint.startsWith("https://fcm.googleapis.com/"));
    assert.match(sub.p256dh, /^[\w-]{87}$/u);
    assert.match(sub.auth, /^[\w-]{22}$/u);

    const payloadBytes = new Uint8Array([0x00, 0xff, 0xfe, 0x01, 0x42]);
    const mock = createFetchMock(() => new Response(null, { status: 201 }));
    await mock.fetch("https://example.com/upload", { body: payloadBytes, method: "POST" });
    assert.deepEqual(mock.calls[0]?.bodyBytes, payloadBytes);
  });
});
