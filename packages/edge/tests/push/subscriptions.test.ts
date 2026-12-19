import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMockD1Database, createTestClock } from "@santi020k/edge-testing";
import {
  createPushSubscriptionStore,
  PUSH_SUBSCRIPTIONS_MIGRATION_SQL,
  type PushDeliveryOutcome,
  type PushSubscriptionRecord,
} from "../../src/push/index.js";

const WEB_ENDPOINT = "https://fcm.googleapis.com/fcm/send/device-a";
const APNS_TOKEN = "a".repeat(64);
const WEB_KEYS = { auth: "test-auth-secret", p256dh: "BPublicKey_-" };

async function setup() {
  const db = createMockD1Database();
  await db.exec(PUSH_SUBSCRIPTIONS_MIGRATION_SQL);
  await db.exec(PUSH_SUBSCRIPTIONS_MIGRATION_SQL);
  const clock = createTestClock(1_800_000_000_000);
  return { clock, db, store: createPushSubscriptionStore(db, { now: () => clock.now() }) };
}

describe("@santi020k/edge/push subscription store", () => {
  it("saves, refreshes, lists, and moves a device to the subject that saved it last", async () => {
    const { clock, db, store } = await setup();
    try {
      const first = await store.save({ keys: WEB_KEYS, platform: "web", subject: "usr_1", target: WEB_ENDPOINT });
      assert.match(first.id, /^push_[a-z\d]{26}$/u);
      assert.deepEqual(first.keys, WEB_KEYS);
      await store.save({ platform: "apns", subject: "usr_1", target: APNS_TOKEN });

      clock.advance(1000);
      const refreshed = await store.save({ platform: "web", subject: "usr_1", target: WEB_ENDPOINT });
      assert.equal(refreshed.id, first.id);
      assert.equal(refreshed.createdAt, first.createdAt);
      assert.equal(refreshed.updatedAt, first.updatedAt + 1000);
      assert.equal(refreshed.keys, undefined);

      const moved = await store.save({ platform: "apns", subject: "usr_2", target: APNS_TOKEN });
      assert.equal(moved.createdAt, clock.now());
      assert.deepEqual(
        (await store.list("usr_1")).map((record) => record.platform),
        ["web"],
      );
      assert.deepEqual(
        (await store.list("usr_2")).map((record) => record.target),
        [APNS_TOKEN],
      );

      assert.equal(await store.remove("apns", APNS_TOKEN), true);
      assert.equal(await store.remove("apns", APNS_TOKEN), false);
      assert.equal(await store.removeSubject("usr_1"), 1);
      assert.deepEqual(await store.list("usr_1"), []);
    } finally {
      db.close();
    }
  });

  it("rejects endpoints outside the push allowlist, malformed tokens, and stray keys", async () => {
    const { db, store } = await setup();
    try {
      await assert.rejects(
        store.save({ platform: "web", subject: "usr_1", target: "https://169.254.169.254/latest" }),
        TypeError,
      );
      await assert.rejects(store.save({ platform: "apns", subject: "usr_1", target: "not-hex" }), TypeError);
      await assert.rejects(
        store.save({ keys: WEB_KEYS, platform: "fcm", subject: "usr_1", target: "fcm-token" }),
        TypeError,
      );
      await assert.rejects(
        store.save({ keys: { auth: "a b", p256dh: "x" }, platform: "web", subject: "usr_1", target: WEB_ENDPOINT }),
        TypeError,
      );
      await assert.rejects(store.save({ platform: "sms" as "web", subject: "usr_1", target: "x" }), TypeError);
      await assert.rejects(store.list(""), TypeError);
      const custom = await store.save({
        allowedWebPushHosts: ["push.example.com"],
        platform: "web",
        subject: "usr_1",
        target: "https://push.example.com/abc",
      });
      assert.equal(custom.target, "https://push.example.com/abc");
    } finally {
      db.close();
    }
  });

  it("fans out to every device, prunes dead targets, and reports the rest", async () => {
    const { db, store } = await setup();
    try {
      await store.save({ keys: WEB_KEYS, platform: "web", subject: "usr_1", target: WEB_ENDPOINT });
      await store.save({ platform: "web", subject: "usr_1", target: "https://fcm.googleapis.com/fcm/send/dead" });
      await store.save({ platform: "fcm", subject: "usr_1", target: "fcm-token-throttled" });
      await store.save({ platform: "fcm", subject: "usr_1", target: "fcm-token-throws" });
      await store.save({ platform: "apns", subject: "usr_1", target: APNS_TOKEN });
      await store.save({ platform: "fcm", subject: "usr_2", target: "fcm-token-other-user" });

      const seen: PushSubscriptionRecord[] = [];
      const report = await store.notifySubject({
        senders: {
          fcm: (subscription): Promise<PushDeliveryOutcome> => {
            seen.push(subscription);
            if (subscription.target.endsWith("throws")) {
              return Promise.reject(new Error("network down"));
            }
            return Promise.resolve({ reason: "QUOTA_EXCEEDED", retryAfterMs: 5000, status: "rate_limited" });
          },
          web: (subscription): Promise<PushDeliveryOutcome> => {
            seen.push(subscription);
            return Promise.resolve(
              subscription.target.endsWith("dead")
                ? { reason: "Gone", status: "invalid_token" }
                : { status: "delivered" },
            );
          },
        },
        subject: "usr_1",
      });

      assert.equal(report.delivered, 1);
      assert.equal(report.removed, 1);
      assert.equal(report.skipped, 1);
      assert.equal(report.failed.length, 1);
      assert.equal(report.failed[0]?.outcome.status, "rate_limited");
      assert.equal(report.errors.length, 1);
      assert.equal(report.errors[0]?.subscription.target, "fcm-token-throws");
      assert.ok(seen.every((subscription) => subscription.subject === "usr_1"));
      assert.deepEqual(seen.find((subscription) => subscription.target === WEB_ENDPOINT)?.keys, WEB_KEYS);

      const remaining = (await store.list("usr_1")).map((record) => record.target).sort();
      assert.deepEqual(remaining, [APNS_TOKEN, WEB_ENDPOINT, "fcm-token-throttled", "fcm-token-throws"].sort());
    } finally {
      db.close();
    }
  });
});
