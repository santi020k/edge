import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMockD1Database, createTestClock } from "@santi020k/edge-testing";
import {
  appStoreTransactionToEntitlement,
  BILLING_MIGRATION_SQL,
  createEntitlementLedger,
  type GooglePlaySubscriptionPurchaseV2,
  type GooglePlaySubscriptionState,
  googlePlaySubscriptionToEntitlement,
} from "../../src/billing/index.js";
import { EdgeError } from "../../src/core/index.js";

const clock = createTestClock(Date.UTC(2026, 11, 18, 12, 0, 0));
const now = () => clock.now();
const eventAt = clock.now() - 1000;
const future = new Date(clock.now() + 30 * 86_400_000).toISOString();
const past = new Date(clock.now() - 86_400_000).toISOString();

const subscription = (
  subscriptionState: GooglePlaySubscriptionState,
  lineItems: GooglePlaySubscriptionPurchaseV2["lineItems"] = [{ expiryTime: future, productId: "premium" }],
): GooglePlaySubscriptionPurchaseV2 => ({
  regionCode: "US",
  lineItems,
  subscriptionState,
});

const map = (value: GooglePlaySubscriptionPurchaseV2, revoked?: boolean) =>
  googlePlaySubscriptionToEntitlement(value, {
    eventAt,
    now,
    purchaseToken: "purchase-token-1",
    ...(revoked === undefined ? {} : { revoked }),
  });

describe("googlePlaySubscriptionToEntitlement", () => {
  it("keeps access while active, canceled before expiry, or in grace", () => {
    const expected = {
      eventAt,
      expiresAt: Date.parse(future),
      externalRef: "purchase-token-1",
      planKey: "premium",
      provider: "google",
    };
    assert.deepEqual(map(subscription("SUBSCRIPTION_STATE_ACTIVE")), { ...expected, status: "active" });
    // Canceled only turns renewal off; access continues until expiryTime.
    assert.deepEqual(map(subscription("SUBSCRIPTION_STATE_CANCELED")), { ...expected, status: "active" });
    assert.deepEqual(map(subscription("SUBSCRIPTION_STATE_IN_GRACE_PERIOD")), { ...expected, status: "grace" });
    // A revoked flag never overrides a state that still grants access.
    assert.equal(map(subscription("SUBSCRIPTION_STATE_ACTIVE"), true)?.status, "active");
  });

  it("withholds access on hold, while paused, after expiry and after revocation", () => {
    const onPast = [{ expiryTime: past, productId: "premium" }];
    assert.equal(map(subscription("SUBSCRIPTION_STATE_ON_HOLD", onPast))?.status, "expired");
    assert.equal(map(subscription("SUBSCRIPTION_STATE_PAUSED", onPast))?.status, "expired");
    assert.equal(map(subscription("SUBSCRIPTION_STATE_EXPIRED", onPast))?.status, "expired");
    assert.equal(map(subscription("SUBSCRIPTION_STATE_EXPIRED", onPast), true)?.status, "revoked");
    // Prepaid plans report CANCELED after their expiry; an entitling state with a past expiry is expired.
    assert.equal(map(subscription("SUBSCRIPTION_STATE_CANCELED", onPast))?.status, "expired");
    assert.equal(map(subscription("SUBSCRIPTION_STATE_ACTIVE", onPast))?.status, "expired");
    assert.equal(map(subscription("SUBSCRIPTION_STATE_CANCELED", onPast), true)?.status, "revoked");
    // Expiry is not required once access has ended.
    assert.deepEqual(map(subscription("SUBSCRIPTION_STATE_EXPIRED", [{ productId: "premium" }])), {
      eventAt,
      expiresAt: null,
      externalRef: "purchase-token-1",
      planKey: "premium",
      provider: "google",
      status: "expired",
    });
  });

  it("writes nothing for pending, pending-canceled, unspecified and unknown states", () => {
    for (const state of [
      "SUBSCRIPTION_STATE_PENDING",
      "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED",
      "SUBSCRIPTION_STATE_UNSPECIFIED",
      "SUBSCRIPTION_STATE_FROM_THE_FUTURE",
    ]) {
      assert.equal(map(subscription(state as GooglePlaySubscriptionState)), null, state);
    }
    assert.equal(map({ lineItems: [] }), null);
  });

  it("uses the line item that expires last for the plan and expiry", () => {
    const later = new Date(clock.now() + 60 * 86_400_000).toISOString();
    const update = map(
      subscription("SUBSCRIPTION_STATE_ACTIVE", [
        { expiryTime: future, productId: "premium" },
        { expiryTime: "not a date", productId: "broken" },
        { expiryTime: later, productId: "premium_addon" },
        { expiryTime: later },
      ]),
    );
    assert.equal(update?.planKey, "premium_addon");
    assert.equal(update?.expiresAt, Date.parse(later));
  });

  it("rejects incomplete subscriptions and invalid options", () => {
    const incomplete = (error: unknown) => {
      assert.ok(error instanceof EdgeError);
      assert.equal(error.code, "google_play_subscription_incomplete");
      assert.equal(error.status, 502);
      return true;
    };
    assert.throws(() => map(subscription("SUBSCRIPTION_STATE_ACTIVE", [])), incomplete);
    assert.throws(() => map(subscription("SUBSCRIPTION_STATE_EXPIRED", [{ expiryTime: past }])), incomplete);
    assert.throws(() => map(subscription("SUBSCRIPTION_STATE_ACTIVE", [{ productId: "premium" }])), incomplete);
    assert.throws(
      () => map(subscription("SUBSCRIPTION_STATE_IN_GRACE_PERIOD", [{ expiryTime: "", productId: "premium" }])),
      incomplete,
    );

    const active = subscription("SUBSCRIPTION_STATE_ACTIVE");
    assert.throws(
      () => googlePlaySubscriptionToEntitlement(active, { eventAt: Number.NaN, purchaseToken: "t" }),
      RangeError,
    );
    assert.throws(() => googlePlaySubscriptionToEntitlement(active, { eventAt: -1, purchaseToken: "t" }), RangeError);
    assert.throws(() => googlePlaySubscriptionToEntitlement(active, { eventAt, purchaseToken: "" }), TypeError);
  });
});

describe("appStoreTransactionToEntitlement", () => {
  const transaction = {
    expiresDate: clock.now() + 86_400_000,
    originalTransactionId: "2000000000000001",
    productId: "com.example.pro.monthly",
    signedDate: clock.now() - 5000,
  };

  it("maps active, expired and revoked transactions with signedDate as eventAt", () => {
    assert.deepEqual(appStoreTransactionToEntitlement(transaction, { now }), {
      eventAt: transaction.signedDate,
      expiresAt: transaction.expiresDate,
      externalRef: "2000000000000001",
      planKey: "com.example.pro.monthly",
      provider: "apple",
      status: "active",
    });
    assert.equal(
      appStoreTransactionToEntitlement({ ...transaction, expiresDate: clock.now() }, { now })?.status,
      "expired",
    );
    assert.equal(
      appStoreTransactionToEntitlement({ ...transaction, revocationDate: clock.now() - 1000 }, { now }).status,
      "revoked",
    );
    // Revocation wins over expiry, and non-consumables never expire.
    assert.equal(
      appStoreTransactionToEntitlement(
        { ...transaction, expiresDate: clock.now() - 1, revocationDate: clock.now() - 1000 },
        { now },
      ).status,
      "revoked",
    );
    const lifetime = appStoreTransactionToEntitlement(
      { originalTransactionId: "2000000000000002", productId: "com.example.lifetime", signedDate: clock.now() },
      { now },
    );
    assert.equal(lifetime.status, "active");
    assert.equal(lifetime.expiresAt, null);
  });

  it("rejects malformed optional dates on directly decoded transactions", () => {
    for (const field of ["expiresDate", "revocationDate"]) {
      for (const value of [
        "invalid",
        null,
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
      ]) {
        assert.throws(() => appStoreTransactionToEntitlement({ ...transaction, [field]: value }, { now }), RangeError);
      }
    }
    assert.equal(appStoreTransactionToEntitlement({ ...transaction, expiresDate: 0 }, { now }).status, "expired");
    assert.equal(appStoreTransactionToEntitlement({ ...transaction, revocationDate: 0 }, { now }).status, "revoked");
  });

  it("requires signedDate, originalTransactionId and productId", () => {
    const { signedDate: _signedDate, ...unsigned } = transaction;
    assert.throws(() => appStoreTransactionToEntitlement(unsigned, { now }), RangeError);
    assert.throws(() => appStoreTransactionToEntitlement({ ...transaction, signedDate: 1.5 }, { now }), RangeError);
    assert.throws(() => appStoreTransactionToEntitlement({ ...transaction, productId: "" }, { now }), TypeError);
    assert.throws(
      () => appStoreTransactionToEntitlement({ ...transaction, originalTransactionId: "" }, { now }),
      TypeError,
    );
  });
});

describe("store mappings feed the entitlement ledger", () => {
  it("writes Google Play and App Store updates straight to the ledger in event order", async () => {
    const db = createMockD1Database();
    try {
      await db.exec(BILLING_MIGRATION_SQL);
      const ledger = createEntitlementLedger(db, { now });
      const owned = { productKey: "doppel", subjectId: "user_1" };

      const renewed = map(subscription("SUBSCRIPTION_STATE_ACTIVE"));
      assert.ok(renewed);
      assert.equal(await ledger.upsertEntitlement({ ...renewed, ...owned }), true);
      assert.equal(await ledger.hasEntitlement("user_1", "doppel"), true);
      const [record] = await ledger.getActiveEntitlements("user_1");
      assert.equal(record?.provider, "google");
      assert.equal(record?.externalRef, "purchase-token-1");

      // A revocation with a newer event time removes access; the older renewal cannot bring it back.
      const revoked = googlePlaySubscriptionToEntitlement(
        subscription("SUBSCRIPTION_STATE_EXPIRED", [{ expiryTime: past, productId: "premium" }]),
        { eventAt: eventAt + 500, now, purchaseToken: "purchase-token-1", revoked: true },
      );
      assert.ok(revoked);
      assert.equal(await ledger.upsertEntitlement({ ...revoked, ...owned }), true);
      assert.equal(await ledger.upsertEntitlement({ ...renewed, ...owned }), false);
      assert.equal(await ledger.hasEntitlement("user_1", "doppel"), false);

      const apple = appStoreTransactionToEntitlement(
        {
          expiresDate: clock.now() + 86_400_000,
          originalTransactionId: "2000000000000001",
          productId: "com.example.pro.monthly",
          signedDate: clock.now(),
        },
        { now },
      );
      assert.equal(await ledger.upsertEntitlement({ ...apple, productKey: "doppel", subjectId: "user_2" }), true);
      assert.equal(await ledger.hasEntitlement("user_2", "doppel"), true);
    } finally {
      db.close();
    }
  });
});
