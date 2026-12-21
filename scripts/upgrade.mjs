// Run inside the clean consumer after installing the published version under aliases.
import assert from "node:assert/strict";

async function load(runtime, fixtures) {
  const [billing, r2, testing] = await Promise.all([
    import(`${runtime}/billing`),
    import(`${runtime}/r2`),
    import(fixtures),
  ]);
  return { billing, r2, testing };
}
const release = await load("previous-edge", "previous-testing");
const candidate = await load("@santi020k/edge", "@santi020k/edge-testing");

async function checkTransition(from, to) {
  const clock = from.testing.createTestClock(1_800_000_000_000);
  const db = from.testing.createMockD1Database();
  try {
    const migrations = ({ billing }) => [{ name: "0001_billing.sql", sql: billing.BILLING_MIGRATION_SQL }];
    await from.testing.applyD1Migrations(db, migrations(from));
    const before = from.billing.createEntitlementLedger(db, { now: clock.now });
    assert.equal(await before.recordWebhookEventOnce("apple", "event", "renewal"), true);
    await before.upsertEntitlement({
      eventAt: clock.now(),
      expiresAt: clock.now() + 60_000,
      externalRef: "ref",
      planKey: "monthly",
      productKey: "pro",
      provider: "apple",
      status: "active",
      subjectId: "customer",
    });
    assert.deepEqual(await to.testing.applyD1Migrations(db, migrations(to)), []);
    const after = to.billing.createEntitlementLedger(db, { now: clock.now });
    assert.equal(await after.recordWebhookEventOnce("apple", "event", "renewal"), false);
    assert.equal(await after.hasEntitlement("customer", "pro"), true);

    const bucket = from.testing.createMockR2Bucket(() => new Date(clock.now()));
    const key = "images/sample";
    const secret = crypto.randomUUID();
    await bucket.put(key, "saved");
    const token = await from.r2.createSignedObjectToken({
      action: "read",
      key,
      now: clock.now,
      secret,
      ttlSeconds: 60,
    });
    const verify = () => to.r2.verifySignedObjectToken({ expectedAction: "read", now: clock.now, secret, token });
    const claims = await verify();
    assert.equal(claims.key, key);
    const response = await to.r2.serveProtectedObject(bucket, claims.key);
    assert.equal(await response.text(), "saved");
    clock.advance(60_000);
    assert.equal(await after.hasEntitlement("customer", "pro"), false);
    await assert.rejects(verify(), { code: "r2_token_expired", status: 401 });
  } finally {
    db.close();
  }
}
await checkTransition(release, candidate);
await checkTransition(candidate, release);
console.log("Edge upgrade and rollback preserved D1 records, duplicate detection, signed reads and expiry.");
