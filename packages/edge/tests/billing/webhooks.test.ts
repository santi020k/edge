import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestClock } from "@santi020k/edge-testing";
import { verifyLemonSqueezyWebhook, verifyPaddleWebhook, verifyStripeWebhook } from "../../src/billing/index.js";
import { EdgeError, hmacSha256Hex } from "../../src/core/index.js";

const clock = createTestClock(1_700_000_000_000);
const now = () => clock.now();
const ts = Math.floor(clock.now() / 1000);
const payload = '{"id":"evt_1","type":"customer.subscription.updated","data":{"object":{"amount":1000}}}';
const tampered = payload.replace("1000", "1");

const edgeError = (code: string) => (error: unknown) => {
  assert.ok(error instanceof EdgeError, `expected EdgeError, got ${String(error)}`);
  assert.equal(error.code, code);
  assert.equal(error.status, 401);
  return true;
};

describe("Stripe webhook verification", () => {
  const secret = "whsec_test_secret";
  const sign = (timestamp: number | string, body = payload, key = secret) => hmacSha256Hex(key, `${timestamp}.${body}`);

  it("accepts a valid signature and any matching v1 among several (secret rotation)", async () => {
    const valid = await sign(ts);
    const stale = await sign(ts, payload, "whsec_old_secret");
    assert.deepEqual(await verifyStripeWebhook({ now, payload, secret, signatureHeader: `t=${ts},v1=${valid}` }), {
      timestamp: ts,
    });
    const rotated = `t=${ts}, v1=${stale}, v1=${valid}, v0=deadbeef`;
    assert.equal((await verifyStripeWebhook({ now, payload, secret, signatureHeader: rotated })).timestamp, ts);
  });

  it("rejects tampered bodies, wrong secrets, and v0-only headers", async () => {
    const valid = await sign(ts);
    const header = `t=${ts},v1=${valid}`;
    await assert.rejects(
      verifyStripeWebhook({ now, payload: tampered, secret, signatureHeader: header }),
      edgeError("billing_signature_invalid"),
    );
    await assert.rejects(
      verifyStripeWebhook({ now, payload, secret: "whsec_other", signatureHeader: header }),
      edgeError("billing_signature_invalid"),
    );
    await assert.rejects(
      verifyStripeWebhook({ now, payload, secret, signatureHeader: `t=${ts},v0=${valid}` }),
      edgeError("billing_signature_malformed"),
    );
  });

  it("rejects a replayed signature whose timestamp was swapped for a fresh one", async () => {
    const oldTs = ts - 3600;
    const oldSignature = await sign(oldTs);
    await assert.rejects(
      verifyStripeWebhook({ now, payload, secret, signatureHeader: `t=${ts},v1=${oldSignature}` }),
      edgeError("billing_signature_invalid"),
    );
    await assert.rejects(
      verifyStripeWebhook({ now, payload, secret, signatureHeader: `t=${oldTs},v1=${oldSignature}` }),
      edgeError("billing_webhook_stale"),
    );
  });

  it("enforces the tolerance window on both sides, inclusive of the boundary", async () => {
    const at = async (timestamp: number, toleranceSeconds?: number) =>
      verifyStripeWebhook({
        now,
        payload,
        secret,
        signatureHeader: `t=${timestamp},v1=${await sign(timestamp)}`,
        ...(toleranceSeconds === undefined ? {} : { toleranceSeconds }),
      });

    assert.equal((await at(ts - 300)).timestamp, ts - 300);
    assert.equal((await at(ts + 300)).timestamp, ts + 300);
    await assert.rejects(at(ts - 301), edgeError("billing_webhook_stale"));
    await assert.rejects(at(ts + 301), edgeError("billing_webhook_stale"));
    await assert.rejects(at(ts - 10, 5), edgeError("billing_webhook_stale"));
    await assert.rejects(at(ts, 0), RangeError);
    await assert.rejects(at(ts, Number.POSITIVE_INFINITY), RangeError);
  });

  it("rejects malformed timestamps instead of loosely parsing them", async () => {
    const valid = await sign(ts);
    for (const header of [
      `v1=${valid}`,
      `t=,v1=${valid}`,
      `t=${ts}abc,v1=${valid}`,
      `t=-${ts},v1=${valid}`,
      `t=${ts}.5,v1=${valid}`,
      `t=1e9,v1=${valid}`,
      `t=${ts}`,
      "",
    ]) {
      await assert.rejects(
        verifyStripeWebhook({ now, payload, secret, signatureHeader: header }),
        edgeError("billing_signature_malformed"),
      );
    }
  });
});

describe("Paddle Billing webhook verification", () => {
  const secret = "pdl_notification_secret";
  const sign = (timestamp: number, body = payload, key = secret) => hmacSha256Hex(key, `${timestamp}:${body}`);

  it("accepts ts:body signatures, including rotated h1 values", async () => {
    const valid = await sign(ts);
    const other = await sign(ts, payload, "pdl_old");
    assert.equal(
      (await verifyPaddleWebhook({ now, payload, secret, signatureHeader: `ts=${ts};h1=${valid}` })).timestamp,
      ts,
    );
    assert.equal(
      (await verifyPaddleWebhook({ now, payload, secret, signatureHeader: `ts=${ts}; h1=${other}; h1=${valid}` }))
        .timestamp,
      ts,
    );
  });

  it("rejects tampered bodies, Stripe-style signing input, and stale timestamps", async () => {
    const valid = await sign(ts);
    await assert.rejects(
      verifyPaddleWebhook({ now, payload: tampered, secret, signatureHeader: `ts=${ts};h1=${valid}` }),
      edgeError("billing_signature_invalid"),
    );
    const dotSigned = await hmacSha256Hex(secret, `${ts}.${payload}`);
    await assert.rejects(
      verifyPaddleWebhook({ now, payload, secret, signatureHeader: `ts=${ts};h1=${dotSigned}` }),
      edgeError("billing_signature_invalid"),
    );
    const staleTs = ts - 900;
    await assert.rejects(
      verifyPaddleWebhook({ now, payload, secret, signatureHeader: `ts=${staleTs};h1=${await sign(staleTs)}` }),
      edgeError("billing_webhook_stale"),
    );
    await assert.rejects(
      verifyPaddleWebhook({ now, payload, secret, signatureHeader: `ts=${ts},h1=${valid}` }),
      edgeError("billing_signature_malformed"),
    );
  });
});

describe("Lemon Squeezy webhook verification", () => {
  const secret = "ls_signing_secret";

  it("accepts the hex HMAC of the raw body regardless of hex case", async () => {
    const signature = await hmacSha256Hex(secret, payload);
    await assert.doesNotReject(verifyLemonSqueezyWebhook({ payload, secret, signatureHeader: signature }));
    await assert.doesNotReject(
      verifyLemonSqueezyWebhook({ payload, secret, signatureHeader: ` ${signature.toUpperCase()} ` }),
    );
  });

  it("rejects tampered bodies, wrong secrets, truncated and non-hex signatures", async () => {
    const signature = await hmacSha256Hex(secret, payload);
    await assert.rejects(
      verifyLemonSqueezyWebhook({ payload: tampered, secret, signatureHeader: signature }),
      edgeError("billing_signature_invalid"),
    );
    await assert.rejects(
      verifyLemonSqueezyWebhook({ payload, secret: "other", signatureHeader: signature }),
      edgeError("billing_signature_invalid"),
    );
    for (const header of [signature.slice(0, 63), `${signature}00`, "z".repeat(64), "", `sha256=${signature}`]) {
      await assert.rejects(
        verifyLemonSqueezyWebhook({ payload, secret, signatureHeader: header }),
        edgeError("billing_signature_malformed"),
      );
    }
  });
});
