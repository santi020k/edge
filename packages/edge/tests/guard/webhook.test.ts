import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EdgeError, hmacSha256Hex } from "../../src/core/index.js";
import { verifyHmacSha256Signature, verifyMetaWebhook, verifyMetaWebhookChallenge } from "../../src/guard/index.js";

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

describe("@santi020k/edge/guard HMAC and Meta webhooks", () => {
  it("verifies raw-byte and string Meta X-Hub-Signature-256 signatures in constant time", async () => {
    const appSecret = "meta-app-secret-for-testing";
    const rawBody = new TextEncoder().encode('{"object":"whatsapp_business_account","text":"hola niño"}');
    const hex = await hmacSha256Hex(appSecret, rawBody);

    await verifyMetaWebhook({
      appSecret,
      payload: rawBody,
      signatureHeader: `sha256=${hex}`,
    });

    await verifyMetaWebhook({
      appSecret,
      payload: new TextDecoder().decode(rawBody),
      signatureHeader: `sha256=${hex.toUpperCase()}`,
    });

    const malformed = await rejectsWith(
      verifyMetaWebhook({
        appSecret,
        payload: rawBody,
        signatureHeader: hex,
      }),
      "webhook_signature_malformed",
      401,
    );
    assert.equal(malformed.code, "webhook_signature_malformed");

    const invalidSig = await rejectsWith(
      verifyMetaWebhook({
        appSecret,
        payload: rawBody,
        signatureHeader: `sha256=${"0".repeat(64)}`,
      }),
      "webhook_signature_invalid",
      401,
    );
    assert.equal(invalidSig.code, "webhook_signature_invalid");

    const tampered = await rejectsWith(
      verifyMetaWebhook({
        appSecret,
        payload: new TextEncoder().encode('{"object":"tampered"}'),
        signatureHeader: `sha256=${hex}`,
      }),
      "webhook_signature_invalid",
      401,
    );
    assert.equal(tampered.code, "webhook_signature_invalid");
  });

  it("supports custom and empty prefixes in verifyHmacSha256Signature", async () => {
    const secret = "generic-webhook-secret";
    const payload = '{"event":"updated"}';
    const digest = await hmacSha256Hex(secret, payload);

    await verifyHmacSha256Signature({ payload, prefix: "", secret, signatureHeader: digest });
    await verifyHmacSha256Signature({ payload, prefix: "v1=", secret, signatureHeader: `v1=${digest}` });

    await assert.rejects(
      () => verifyHmacSha256Signature({ payload, secret: "", signatureHeader: `sha256=${digest}` }),
      TypeError,
    );
  });

  it("verifies Meta webhook subscription challenges in constant time and rejects invalid requests", () => {
    const validRequest = new Request(
      "https://api.example.com/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-secret-123&hub.challenge=987654321",
    );
    assert.deepEqual(verifyMetaWebhookChallenge({ request: validRequest, verifyToken: "verify-secret-123" }), {
      challenge: "987654321",
    });

    const wrongToken = new Request(
      "https://api.example.com/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=987654321",
    );
    assert.throws(
      () => verifyMetaWebhookChallenge({ request: wrongToken, verifyToken: "verify-secret-123" }),
      (error: unknown) =>
        error instanceof EdgeError && error.code === "meta_webhook_challenge_failed" && error.status === 403,
    );

    const wrongMode = new Request(
      "https://api.example.com/webhooks/whatsapp?hub.mode=unsubscribe&hub.verify_token=verify-secret-123&hub.challenge=987654321",
    );
    assert.throws(
      () => verifyMetaWebhookChallenge({ request: wrongMode, verifyToken: "verify-secret-123" }),
      (error: unknown) =>
        error instanceof EdgeError && error.code === "meta_webhook_challenge_failed" && error.status === 403,
    );

    const injectedControl = new URL(
      "https://api.example.com/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-secret-123&hub.challenge=ok%0d%0aSet-Cookie:a=b",
    );
    assert.throws(
      () => verifyMetaWebhookChallenge({ request: injectedControl, verifyToken: "verify-secret-123" }),
      (error: unknown) =>
        error instanceof EdgeError && error.code === "meta_webhook_challenge_failed" && error.status === 403,
    );

    assert.throws(() => verifyMetaWebhookChallenge({ request: validRequest, verifyToken: "" }), TypeError);
  });
});
