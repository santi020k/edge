import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMockD1Database, createTestClock } from "@santi020k/edge-testing";
import {
  BILLING_MIGRATION_SQL,
  createEntitlementLedger,
  verifyLemonSqueezyWebhook,
  verifyPaddleWebhook,
  verifyStripeWebhook,
} from "../../src/billing/index.js";
import { hmacSha256Hex } from "../../src/core/index.js";

describe("@santi020k/edge/billing webhook verification", () => {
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

describe("@santi020k/edge/billing D1 entitlement ledger", () => {
  it("keeps one grant when a webhook is replayed after reapplying the billing migration", async () => {
    const db = createMockD1Database();
    const clock = createTestClock(1_700_000_000_000);
    try {
      await db.exec(BILLING_MIGRATION_SQL);
      const now = () => clock.now();
      const ledger = createEntitlementLedger(db, { now });
      const grant = {
        eventAt: clock.now(),
        expiresAt: clock.now() + 3_600_000,
        externalRef: "sub_123",
        planKey: "pro-annual",
        productKey: "doppel",
        provider: "stripe",
        status: "active",
        subjectId: "user_1",
      } as const;
      const deliver = async () => {
        const worker = createEntitlementLedger(db, { now });
        if (!(await worker.recordWebhookEventOnce(grant.provider, "evt_1", "invoice.paid"))) return false;
        return worker.upsertEntitlement(grant);
      };

      assert.equal(await deliver(), true);
      clock.advance(1000);
      await db.exec(BILLING_MIGRATION_SQL);
      assert.equal(await deliver(), false);

      assert.equal(await ledger.hasEntitlement("user_1", "doppel"), true);
      const active = await ledger.getActiveEntitlements("user_1");
      assert.deepEqual(active, [{ ...grant, updatedAt: grant.eventAt }]);

      clock.advance(3_599_000);
      assert.equal(await ledger.hasEntitlement("user_1", "doppel"), false);
      assert.deepEqual(await ledger.getActiveEntitlements("user_1"), []);
    } finally {
      db.close();
    }
  });

  it("rejects invalid expiry times before SQLite can turn a failed date parse into an unlimited grant", async () => {
    const db = createMockD1Database();
    try {
      await db.exec(BILLING_MIGRATION_SQL);
      const ledger = createEntitlementLedger(db);
      const grant = {
        eventAt: 1000,
        planKey: "pro",
        productKey: "premium",
        provider: "stripe",
        status: "active",
        subjectId: "user_1",
      } as const;
      for (const expiresAt of [Date.parse("invalid"), Number.POSITIVE_INFINITY, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        await assert.rejects(ledger.upsertEntitlement({ ...grant, expiresAt }), /expiresAt/u);
      }
      assert.equal(await ledger.hasEntitlement(grant.subjectId, grant.productKey), false);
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

  it("keeps a new purchase token active when the replaced token's later expiry arrives first", async () => {
    const db = createMockD1Database();
    const clock = createTestClock(1_700_000_000_000);
    try {
      await db.exec(BILLING_MIGRATION_SQL);
      const ledger = createEntitlementLedger(db, { now: () => clock.now() });
      const base = { planKey: "premium", productKey: "doppel", provider: "google", subjectId: "user_3" } as const;
      const expiresAt = clock.now() + 30 * 86_400_000;

      await ledger.upsertEntitlement({ ...base, eventAt: 4000, expiresAt, externalRef: "token-a", status: "active" });
      // Upgrade: token A's expiry (5001) is processed before token B's purchase (5000).
      assert.equal(
        await ledger.upsertEntitlement({ ...base, eventAt: 5001, externalRef: "token-a", status: "expired" }),
        true,
      );
      assert.equal(
        await ledger.upsertEntitlement({ ...base, eventAt: 5000, expiresAt, externalRef: "token-b", status: "active" }),
        true,
      );
      assert.equal(await ledger.hasEntitlement("user_3", "doppel"), true);
      const [record] = await ledger.getActiveEntitlements("user_3");
      assert.equal(record?.externalRef, "token-b");

      // A late event for the replaced token changes only that token; B's own refund still ends access.
      assert.equal(
        await ledger.upsertEntitlement({ ...base, eventAt: 6000, externalRef: "token-a", status: "revoked" }),
        true,
      );
      assert.equal(await ledger.hasEntitlement("user_3", "doppel"), true);
      assert.equal(
        await ledger.upsertEntitlement({ ...base, eventAt: 7000, externalRef: "token-b", status: "revoked" }),
        true,
      );
      assert.equal(await ledger.hasEntitlement("user_3", "doppel"), false);
    } finally {
      db.close();
    }
  });

  it("lets an access-ending state win a tie at the same event time", async () => {
    const db = createMockD1Database();
    const clock = createTestClock(1_700_000_000_000);
    try {
      await db.exec(BILLING_MIGRATION_SQL);
      const ledger = createEntitlementLedger(db, { now: () => clock.now() });
      const base = { externalRef: "sub_1", planKey: "pro", productKey: "doppel", provider: "stripe" } as const;
      const at = clock.now() - 1000;

      // Refund first, then a renewal stamped with the same second: the refund stays.
      assert.equal(
        await ledger.upsertEntitlement({ ...base, eventAt: at, status: "revoked", subjectId: "user_4" }),
        true,
      );
      assert.equal(
        await ledger.upsertEntitlement({ ...base, eventAt: at, status: "active", subjectId: "user_4" }),
        false,
      );
      assert.equal(await ledger.hasEntitlement("user_4", "doppel"), false);

      // Renewal first, then the refund: the refund applies. Retries of either event are idempotent.
      assert.equal(
        await ledger.upsertEntitlement({ ...base, eventAt: at, status: "active", subjectId: "user_5" }),
        true,
      );
      assert.equal(
        await ledger.upsertEntitlement({ ...base, eventAt: at, status: "active", subjectId: "user_5" }),
        true,
      );
      assert.equal(
        await ledger.upsertEntitlement({ ...base, eventAt: at, status: "revoked", subjectId: "user_5" }),
        true,
      );
      assert.equal(
        await ledger.upsertEntitlement({ ...base, eventAt: at, status: "revoked", subjectId: "user_5" }),
        true,
      );
      assert.equal(await ledger.hasEntitlement("user_5", "doppel"), false);
    } finally {
      db.close();
    }
  });

  it("reports one record per product from the source that lasts longest", async () => {
    const db = createMockD1Database();
    const clock = createTestClock(1_700_000_000_000);
    try {
      await db.exec(BILLING_MIGRATION_SQL);
      const ledger = createEntitlementLedger(db, { now: () => clock.now() });
      const day = 86_400_000;
      const write = (
        productKey: string,
        provider: "apple" | "paddle" | "stripe",
        externalRef: string | null,
        expiresAt: number | null,
      ) =>
        ledger.upsertEntitlement({
          eventAt: clock.now(),
          expiresAt,
          externalRef,
          planKey: `${provider}-plan`,
          productKey,
          provider,
          status: "active",
          subjectId: "user_6",
        });

      await write("pro", "stripe", "sub_short", clock.now() + day);
      await write("pro", "apple", "2000000000000001", clock.now() + 7 * day);
      await write("extras", "paddle", null, null);
      await write("extras", "stripe", null, clock.now() + day);

      const active = await ledger.getActiveEntitlements("user_6");
      assert.deepEqual(
        active.map(({ externalRef, productKey, provider }) => [productKey, provider, externalRef]),
        [
          ["extras", "paddle", null],
          ["pro", "apple", "2000000000000001"],
        ],
      );

      clock.advance(2 * day);
      assert.deepEqual(
        (await ledger.getActiveEntitlements("user_6")).map(({ productKey, provider }) => `${productKey}:${provider}`),
        ["extras:paddle", "pro:apple"],
      );
    } finally {
      db.close();
    }
  });

  it("forgets a recorded webhook event so the provider's retry is processed", async () => {
    const db = createMockD1Database();
    try {
      await db.exec(BILLING_MIGRATION_SQL);
      const ledger = createEntitlementLedger(db);
      assert.equal(await ledger.recordWebhookEventOnce("stripe", "evt_9", "invoice.paid"), true);
      assert.equal(await ledger.forgetWebhookEvent("stripe", "evt_9"), true);
      assert.equal(await ledger.forgetWebhookEvent("stripe", "evt_9"), false);
      assert.equal(await ledger.recordWebhookEventOnce("stripe", "evt_9", "invoice.paid"), true);
    } finally {
      db.close();
    }
  });
});
