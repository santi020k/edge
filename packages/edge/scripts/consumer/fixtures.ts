import { AI_CACHE_MIGRATION_SQL, createAiCache } from "@santi020k/edge/ai";
import { validateEnv } from "@santi020k/edge/core";
import { serveProtectedObject } from "@santi020k/edge/r2";
import { applyD1Migrations, createMockD1Database, createMockR2Bucket } from "@santi020k/edge-testing";
import { z } from "zod";

const schema = z.object({ PORT: z.string().transform(Number) });
const env = validateEnv(schema, { PORT: "8787" });
if (!env.ok || env.data.PORT.toFixed() !== "8787") throw new Error("Expected a numeric Zod output");

const db = createMockD1Database();
try {
  await applyD1Migrations(db, [AI_CACHE_MIGRATION_SQL]);
  const cache = createAiCache(db);
  await cache.set("message", "hello");
  if ((await cache.get("message")) !== "hello") throw new Error("D1 cache did not round trip");
} finally {
  db.close();
}

const bucket = createMockR2Bucket();
await bucket.put("message.txt", "hello");
const response = await serveProtectedObject(bucket, "message.txt");
if (!response.ok || (await response.text()) !== "hello") throw new Error("R2 object did not round trip");
