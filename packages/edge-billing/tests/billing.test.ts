import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hmacSha256Hex } from "@santi020k/edge-core";
import { createMockD1Database, createTestClock } from "@santi020k/edge-testing";
import {
  BILLING_MIGRATION_SQL,
  createEntitlementLedger,
  verifyLemonSqueezyWebhook,
  verifyPaddleWebhook,
  verifyStripeWebhook,
} from "../src/index.js";

describe("@santi020k/edge-billing webhook verification", () => {
  it("verifies Stripe, Paddle, and Lemon Squeezy signatures and rejects stale or tampered payloads", async () => {
    const clock = createTestClock(1_700_000_000_000);
    const ts = Math.floor(clock.now() / 1000);
    const payload = JSON.stringify({ id: "evt_1", type: "checkout.session.completed" });

    const stripeSig = await hmacSha256Hex("whsec_stripe", `${ts}.${payload}`);
    const stripeOk = await verifyStripeWebhook({
      now: () => clock.now(),
      payload,
      secret: "whsec_stripe",
      signatureHeader: `t=${ts},v1=${stripeSig}`,
    });
    assert.equal(stripeOk.timestamp, ts);

    await assert.rejects(() =>
      verifyStripeWebhook({
        now: () => clock.now() + 600_000,
        payload,
        secret: "whsec_stripe",
        signatureHeader: `t=${ts},v1=${stripeSig}`,
      }),
    );

    const paddleSig = await hmacSha256Hex("pdl_secret", `${ts}:${payload}`);
    const paddleOk = await verifyPaddleWebhook({
      now: () => clock.now(),
      payload,
      secret: "pdl_secret",
      signatureHeader: `ts=${ts};h1=${paddleSig}`,
    });
    assert.equal(paddleOk.timestamp, ts);

    const lsSig = await hmacSha256Hex("ls_secret", payload);
    await verifyLemonSqueezyWebhook({ payload, secret: "ls_secret", signatureHeader: lsSig });
    await assert.rejects(() =>
      verifyLemonSqueezyWebhook({ payload: `${payload} `, secret: "ls_secret", signatureHeader: lsSig }),
    );
  });
});

describe("@santi020k/edge-billing D1 entitlement ledger", () => {
  it("deduplicates webhook events and tracks active vs expired entitlements", async () => {
    const db = createMockD1Database();
    const clock = createTestClock(1_700_000_000_000);
    try {
      await db.exec(BILLING_MIGRATION_SQL);
      const ledger = createEntitlementLedger(db, { now: () => clock.now() });

      assert.equal(await ledger.recordWebhookEventOnce("stripe", "evt_1", "invoice.paid"), true);
      assert.equal(await ledger.recordWebhookEventOnce("stripe", "evt_1", "invoice.paid"), false);

      await ledger.upsertEntitlement({
        eventAt: clock.now(),
        expiresAt: clock.now() + 3_600_000,
        externalRef: "sub_123",
        planKey: "pro-annual",
        productKey: "doppel",
        provider: "paddle",
        status: "active",
        subjectId: "user_1",
      });

      assert.equal(await ledger.hasEntitlement("user_1", "doppel"), true);
      const active = await ledger.getActiveEntitlements("user_1");
      assert.equal(active.length, 1);
      assert.equal(active[0]?.planKey, "pro-annual");

      clock.advance(3_601_000);
      assert.equal(await ledger.hasEntitlement("user_1", "doppel"), false);
      assert.deepEqual(await ledger.getActiveEntitlements("user_1"), []);
    } finally {
      db.close();
    }
  });

  it("ignores out-of-order events so a delayed renewal cannot undo a refund", async () => {
    const db = createMockD1Database();
    const clock = createTestClock(1_700_000_000_000);
    try {
      await db.exec(BILLING_MIGRATION_SQL);
      const ledger = createEntitlementLedger(db, { now: () => clock.now() });
      const base = { planKey: "pro", productKey: "coolstead", provider: "stripe", subjectId: "user_9" } as const;
      const renewedAt = clock.now() - 60_000;
      const refundedAt = clock.now() - 30_000;

      // The refund arrives first; the older renewal is delivered afterwards.
      assert.equal(await ledger.upsertEntitlement({ ...base, eventAt: refundedAt, status: "revoked" }), true);
      assert.equal(
        await ledger.upsertEntitlement({
          ...base,
          eventAt: renewedAt,
          expiresAt: clock.now() + 86_400_000,
          status: "active",
        }),
        false,
      );
      assert.equal(await ledger.hasEntitlement("user_9", "coolstead"), false);

      // A retry of the same event (equal timestamp) is idempotent; a genuinely newer event applies.
      assert.equal(await ledger.upsertEntitlement({ ...base, eventAt: refundedAt, status: "revoked" }), true);
      const resubscribedAt = clock.now();
      assert.equal(await ledger.upsertEntitlement({ ...base, eventAt: resubscribedAt, status: "active" }), true);
      const [record] = await ledger.getActiveEntitlements("user_9");
      assert.equal(record?.status, "active");
      assert.equal(record?.eventAt, resubscribedAt);

      await assert.rejects(ledger.upsertEntitlement({ ...base, eventAt: Number.NaN, status: "active" }), RangeError);
      await assert.rejects(ledger.upsertEntitlement({ ...base, eventAt: 1.5, status: "active" }), RangeError);
    } finally {
      db.close();
    }
  });
});
