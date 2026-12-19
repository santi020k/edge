import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMockDurableObjectState, createMockKvNamespace, createTestClock } from "@santi020k/edge-testing";
import { Hono } from "hono";
import { createErrorHandler } from "../../src/core/index.js";
import {
  createDurableObjectRateLimitStore,
  createKvRateLimitStore,
  createRateLimitBindingMiddleware,
  createRateLimitMiddleware,
  RateLimitDurableObject,
  type RateLimitDurableObjectNamespaceLike,
  type RateLimitStore,
} from "../../src/guard/index.js";

const WINDOW_START_MS = 1_700_000_040_000; // exactly on a 60-second bucket boundary

function buildApp(store: RateLimitStore, now: () => number) {
  const app = new Hono();
  app.onError(createErrorHandler());
  app.use(
    "*",
    createRateLimitMiddleware({ hmacSecret: "rl-secret", limit: 2, now, scope: "login", store, windowSeconds: 60 }),
  );
  app.post("/login", (context) => context.json({ ok: true }));
  return app;
}

const fromIp = (ip: string) => ({ headers: { "CF-Connecting-IP": ip }, method: "POST" });

/** Routes each name to its own Durable Object instance, as the Workers runtime does. */
function createNamespace(now: () => number) {
  const instances = new Map<
    string,
    { object: RateLimitDurableObject; state: ReturnType<typeof createMockDurableObjectState> }
  >();
  const namespace: RateLimitDurableObjectNamespaceLike = {
    get: (id) => {
      const name = id as unknown as string;
      let instance = instances.get(name);
      if (!instance) {
        const state = createMockDurableObjectState({ name });
        instance = { object: new RateLimitDurableObject(state, {}, { now }), state };
        instances.set(name, instance);
      }
      const { object } = instance;
      return { fetch: (input, init) => object.fetch(new Request(input, init)) };
    },
    idFromName: (name) => name,
  };
  return { instances, namespace };
}

describe("@santi020k/edge/guard KV and Durable Object rate limiting", () => {
  it("counts hits per hashed key in KV and expires buckets after the window", async () => {
    const clock = createTestClock(WINDOW_START_MS);
    const kv = createMockKvNamespace({ now: clock.now });
    const app = buildApp(createKvRateLimitStore(kv), clock.now);

    assert.equal((await app.request("/login", fromIp("203.0.113.5"))).status, 200);
    assert.equal((await app.request("/login", fromIp("203.0.113.5"))).status, 200);
    const limited = await app.request("/login", fromIp("203.0.113.5"));
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("Retry-After"), "60");
    assert.equal((await app.request("/login", fromIp("198.51.100.7"))).status, 200);

    const keys = Object.keys(kv.dump());
    assert.equal(keys.length, 2);
    assert.ok(keys.every((key) => key.startsWith("edge-rl:") && !key.includes("203.0.113.5")));

    clock.advance(120_000);
    assert.deepEqual(kv.dump(), {});
    assert.equal((await app.request("/login", fromIp("203.0.113.5"))).status, 200);
  });

  it("keeps KV expirations at least 60 seconds out and rejects unsafe prefixes", async () => {
    const clock = createTestClock(WINDOW_START_MS);
    const kv = createMockKvNamespace({ now: clock.now });
    const store = createKvRateLimitStore(kv, { prefix: "short:" });
    const nowSeconds = WINDOW_START_MS / 1000;
    assert.deepEqual(await store.increment("hash", 10, nowSeconds), { count: 1, resetAtEpochSeconds: nowSeconds + 10 });
    assert.deepEqual(await store.increment("hash", 10, nowSeconds), { count: 2, resetAtEpochSeconds: nowSeconds + 10 });
    assert.throws(() => createKvRateLimitStore(kv, { prefix: "bad prefix" }), /prefix/u);
  });

  it("counts in one Durable Object per key and clears storage with an alarm", async () => {
    const clock = createTestClock(WINDOW_START_MS);
    const { instances, namespace } = createNamespace(clock.now);
    const app = buildApp(createDurableObjectRateLimitStore(namespace), clock.now);

    assert.equal((await app.request("/login", fromIp("203.0.113.5"))).status, 200);
    assert.equal((await app.request("/login", fromIp("203.0.113.5"))).status, 200);
    assert.equal((await app.request("/login", fromIp("203.0.113.5"))).status, 429);
    assert.equal((await app.request("/login", fromIp("198.51.100.7"))).status, 200);
    assert.equal(instances.size, 2);
    assert.ok([...instances.keys()].every((name) => !name.includes("203.0.113.5")));

    const [first] = instances.values();
    assert.ok(first);
    assert.equal(await first.state.storage.getAlarm(), WINDOW_START_MS + 60_000);
    await first.object.alarm();
    assert.notDeepEqual(first.state.dump(), {}, "an early alarm keeps the live bucket");

    clock.advance(60_000);
    await first.object.alarm();
    assert.deepEqual(first.state.dump(), {});
  });

  it("rejects malformed Durable Object requests and unreadable answers", async () => {
    const object = new RateLimitDurableObject(createMockDurableObjectState());
    const bad = (body: unknown) =>
      object.fetch(new Request("https://do/increment", { body: JSON.stringify(body), method: "POST" }));
    assert.equal((await object.fetch(new Request("https://do/increment"))).status, 404);
    assert.equal((await object.fetch(new Request("https://do/other", { method: "POST" }))).status, 404);
    assert.equal((await bad({ nowEpochSeconds: 1, windowSeconds: 0 })).status, 400);
    assert.equal((await bad({ nowEpochSeconds: 1, windowSeconds: 32 * 86_400 })).status, 400);
    assert.equal((await bad({ nowEpochSeconds: -1, windowSeconds: 60 })).status, 400);
    assert.equal(
      (await object.fetch(new Request("https://do/increment", { body: "not json", method: "POST" }))).status,
      400,
    );

    const broken = createDurableObjectRateLimitStore({
      get: () => ({ fetch: () => Promise.resolve(Response.json({ count: "1" })) }),
      idFromName: (name) => name,
    });
    await assert.rejects(broken.increment("hash", 60, 0), /answered 200/u);
  });

  it("hashes keys for the Rate Limiting binding and answers 429 when it refuses", async () => {
    const seen: string[] = [];
    let allow = true;
    const app = new Hono();
    app.onError(createErrorHandler());
    app.use(
      "*",
      createRateLimitBindingMiddleware({
        binding: {
          limit: ({ key }) => {
            seen.push(key);
            return Promise.resolve({ success: allow });
          },
        },
        hmacSecret: "rl-secret",
        retryAfterSeconds: 10,
        scope: "api",
      }),
    );
    app.get("/", (context) => context.text("ok"));

    assert.equal((await app.request("/", { headers: { "CF-Connecting-IP": "203.0.113.5" } })).status, 200);
    allow = false;
    const refused = await app.request("/", { headers: { "CF-Connecting-IP": "203.0.113.5" } });
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get("Retry-After"), "10");
    assert.equal(seen.length, 2);
    assert.equal(seen[0], seen[1]);
    assert.ok(!seen[0]?.includes("203.0.113.5"));

    const binding = { limit: () => Promise.resolve({ success: true }) };
    assert.throws(() => createRateLimitBindingMiddleware({ binding, hmacSecret: "", scope: "x" }), /hmacSecret/u);
    assert.throws(
      () => createRateLimitBindingMiddleware({ binding, hmacSecret: "s", retryAfterSeconds: 0, scope: "x" }),
      RangeError,
    );
  });
});
