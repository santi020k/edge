import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMockD1Database, createTestClock } from "@santi020k/edge-testing";
import { Hono } from "hono";
import {
  createErrorHandler,
  IDEMPOTENCY_MIGRATION_SQL,
  idempotencyKeys,
  readJsonBody,
  sha256Hex,
} from "../../src/core/index.js";

async function setup(options: { maxResponseBytes?: number; required?: boolean } = {}) {
  const db = createMockD1Database();
  await db.exec(IDEMPOTENCY_MIGRATION_SQL);
  await db.exec(IDEMPOTENCY_MIGRATION_SQL);
  const clock = createTestClock(1_800_000_000_000);
  const calls: unknown[] = [];
  const app = new Hono();
  app.onError(createErrorHandler());
  app.use(
    "*",
    idempotencyKeys({
      db,
      now: () => clock.now(),
      scope: (context) => context.req.header("X-User") ?? "anonymous",
      ttlSeconds: 60,
      ...options,
    }),
  );
  app.post("/orders", async (context) => {
    const body = await readJsonBody(context.req.raw);
    calls.push(body);
    context.header("Location", `/orders/${calls.length}`);
    return context.json({ id: calls.length }, 201);
  });
  app.post("/flaky", () => {
    calls.push("flaky");
    if (calls.length === 1) {
      throw new Error("database unavailable");
    }
    return new Response("ok", { status: 200 });
  });
  app.post("/big", () => {
    calls.push("big");
    return new Response("x".repeat(100), { headers: { "Content-Type": "text/plain" }, status: 200 });
  });
  app.post("/empty", (context) => {
    calls.push("empty");
    return context.body(null, 204);
  });
  app.post("/binary", () => {
    calls.push("binary");
    return new Response(new Uint8Array([0, 255, 128, 10]), { headers: { "Content-Type": "application/pdf" } });
  });
  app.post("/events", () => {
    calls.push("events");
    return new Response("data: hi\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  app.post("/slow", async (context) => {
    const body = (await readJsonBody(context.req.raw)) as { who: string };
    calls.push(body.who);
    if (body.who === "A") {
      // A outlives its TTL; B takes the key over with another body while A still runs.
      clock.advance(61_000);
      const b = await app.request("/slow", {
        body: JSON.stringify({ who: "B" }),
        headers: { "Content-Type": "application/json", "Idempotency-Key": "slow" },
        method: "POST",
      });
      assert.equal(b.status, 200);
    }
    return context.json({ who: body.who });
  });
  app.get("/orders", (context) => context.text("list"));
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", "Idempotency-Key": "key-1", ...headers },
      method: "POST",
    });
  return { app, calls, clock, db, post };
}

describe("@santi020k/edge/core idempotencyKeys", () => {
  it("runs the first request once and replays its response, scoped per client and expiring", async () => {
    const { calls, clock, db, post } = await setup();
    try {
      const first = await post("/orders", { item: "tea" });
      assert.equal(first.status, 201);
      assert.deepEqual(await first.json(), { id: 1 });
      assert.equal(first.headers.get("Idempotency-Replayed"), null);

      const replay = await post("/orders", { item: "tea" });
      assert.equal(replay.status, 201);
      assert.deepEqual(await replay.json(), { id: 1 });
      assert.equal(replay.headers.get("Idempotency-Replayed"), "true");
      assert.equal(replay.headers.get("Location"), "/orders/1");
      assert.match(replay.headers.get("Content-Type") ?? "", /application\/json/u);
      assert.equal(calls.length, 1);

      const otherUser = await post("/orders", { item: "tea" }, { "X-User": "usr_2" });
      assert.deepEqual(await otherUser.json(), { id: 2 });

      clock.advance(61_000);
      const afterExpiry = await post("/orders", { item: "tea" });
      assert.deepEqual(await afterExpiry.json(), { id: 3 });
      assert.equal(calls.length, 3);
    } finally {
      db.close();
    }
  });

  it("refuses a reused key with another body, a running request, and malformed or missing keys", async () => {
    const { db, post } = await setup({ required: true });
    try {
      await post("/orders", { item: "tea" });
      const reused = await post("/orders", { item: "coffee" });
      assert.equal(reused.status, 422);
      assert.equal(((await reused.json()) as { error: { code: string } }).error.code, "idempotency_key_reused");

      await db
        .prepare(
          "INSERT INTO edge_idempotency_keys (scope, idempotency_key, request_hash, expires_at) VALUES (?, ?, ?, ?)",
        )
        .bind("anonymous", "running", await sha256Hex('POST /orders\n{"item":"tea"}'), Number.MAX_SAFE_INTEGER)
        .run();
      const running = await post("/orders", { item: "tea" }, { "Idempotency-Key": "running" });
      assert.equal(running.status, 409);
      assert.equal(running.headers.get("Retry-After"), "1");

      const bad = await post("/orders", {}, { "Idempotency-Key": "has space" });
      assert.equal(bad.status, 400);
    } finally {
      db.close();
    }
  });

  it("requires a key when asked, skips other methods, and releases keys after errors", async () => {
    const { app, calls, db, post } = await setup({ required: true });
    try {
      const missing = await app.request("/orders", {
        body: "{}",
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(missing.status, 400);
      assert.equal(((await missing.json()) as { error: { code: string } }).error.code, "idempotency_key_required");
      assert.equal((await app.request("/orders")).status, 200);

      const failed = await post("/flaky", {}, { "Idempotency-Key": "flaky" });
      assert.equal(failed.status, 500);
      const retried = await post("/flaky", {}, { "Idempotency-Key": "flaky" });
      assert.equal(retried.status, 200);
      assert.equal(calls.length, 2);
    } finally {
      db.close();
    }
  });

  it("replays only the status of responses larger than maxResponseBytes", async () => {
    const { calls, db, post } = await setup({ maxResponseBytes: 10 });
    try {
      assert.equal((await (await post("/big", {})).text()).length, 100);
      const replay = await post("/big", {});
      assert.equal(replay.status, 200);
      assert.equal(await replay.text(), "");
      assert.equal(calls.length, 1);
    } finally {
      db.close();
    }
  });

  it("replays bodiless statuses, exact binary bytes, and event streams without their body", async () => {
    const { calls, db, post } = await setup();
    try {
      assert.equal((await post("/empty", {}, { "Idempotency-Key": "empty" })).status, 204);
      const emptyReplay = await post("/empty", {}, { "Idempotency-Key": "empty" });
      assert.equal(emptyReplay.status, 204);
      assert.equal(emptyReplay.headers.get("Idempotency-Replayed"), "true");

      await post("/binary", {}, { "Idempotency-Key": "binary" });
      const binaryReplay = await post("/binary", {}, { "Idempotency-Key": "binary" });
      assert.deepEqual([...new Uint8Array(await binaryReplay.arrayBuffer())], [0, 255, 128, 10]);
      assert.equal(binaryReplay.headers.get("Content-Type"), "application/pdf");

      assert.equal(await (await post("/events", {}, { "Idempotency-Key": "events" })).text(), "data: hi\n\n");
      const eventsReplay = await post("/events", {}, { "Idempotency-Key": "events" });
      assert.equal(eventsReplay.status, 200);
      assert.equal(await eventsReplay.text(), "");
      assert.deepEqual(calls, ["empty", "binary", "events"]);
    } finally {
      db.close();
    }
  });

  it("never lets a request that outlived its TTL overwrite the newer request's stored response", async () => {
    const { calls, db, post } = await setup();
    try {
      const a = await post("/slow", { who: "A" }, { "Idempotency-Key": "slow" });
      assert.deepEqual(await a.json(), { who: "A" });
      const retryB = await post("/slow", { who: "B" }, { "Idempotency-Key": "slow" });
      assert.equal(retryB.headers.get("Idempotency-Replayed"), "true");
      assert.deepEqual(await retryB.json(), { who: "B" });
      assert.deepEqual(calls, ["A", "B"]);
    } finally {
      db.close();
    }
  });
});
