import { AI_CACHE_MIGRATION_SQL, createAiCache } from "@santi020k/edge/ai";
import { BILLING_MIGRATION_SQL, createEntitlementLedger } from "@santi020k/edge/billing";
import { validateEnv } from "@santi020k/edge/core";
import { serveProtectedObject } from "@santi020k/edge/r2";
import { applyD1Migrations, createMockD1Database, createMockR2Bucket, createTestClock } from "@santi020k/edge-testing";
import { z } from "zod";

const schema = z.object({ PORT: z.string().transform(Number) });
const env = validateEnv(schema, { PORT: "8787" });
if (!env.ok || env.data.PORT.toFixed() !== "8787") throw new Error("Expected a numeric Zod output");

const db = createMockD1Database();
try {
  const migrations = [
    { name: "0001_cache.sql", sql: AI_CACHE_MIGRATION_SQL },
    { name: "0002_billing.sql", sql: BILLING_MIGRATION_SQL },
  ];
  await applyD1Migrations(db, migrations);
  if ((await applyD1Migrations(db, migrations)).length) throw new Error("D1 migrations ran twice");
  const cache = createAiCache(db);
  await cache.set("message", "hello");
  if ((await cache.get("message")) !== "hello") throw new Error("D1 cache did not round trip");

  // A consumer stores timestamps in seconds and calls its temporary access state grace_period.
  const legacy = { eventSeconds: 1_800_000_000, expirySeconds: 1_800_000_060, status: "grace_period" } as const;
  const clock = createTestClock(legacy.eventSeconds * 1000);
  const ledger = createEntitlementLedger(db, { now: clock.now });
  if (!(await ledger.recordWebhookEventOnce("apple", "renewal", "renewed"))) throw new Error("First event skipped");
  await ledger.upsertEntitlement({
    eventAt: legacy.eventSeconds * 1000,
    expiresAt: legacy.expirySeconds * 1000,
    externalRef: "subscription",
    planKey: "monthly",
    productKey: "pro",
    provider: "apple",
    status: legacy.status === "grace_period" ? "grace" : legacy.status,
    subjectId: "customer",
  });
  if (await ledger.recordWebhookEventOnce("apple", "renewal", "renewed")) throw new Error("Repeated billing event");
  clock.advance(59_999);
  if (!(await ledger.hasEntitlement("customer", "pro"))) throw new Error("Grace period ended early");
  clock.advance(1);
  if (await ledger.hasEntitlement("customer", "pro")) throw new Error("Expired grace period still grants access");
} finally {
  db.close();
}

const bucket = createMockR2Bucket();
await bucket.put("message.txt", "hello");
const response = await serveProtectedObject(bucket, "message.txt");
if (!response.ok || (await response.text()) !== "hello") throw new Error("R2 object did not round trip");
