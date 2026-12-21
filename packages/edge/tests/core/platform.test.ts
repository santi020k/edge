import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMockD1Database, createTestClock } from "@santi020k/edge-testing";
import { Hono } from "hono";
import { z } from "zod";
import {
  acquireLease,
  base64UrlDecodeString,
  base64UrlEncode,
  blockCrossOriginWrites,
  createErrorHandler,
  createLogger,
  createScheduledHandler,
  createSignedToken,
  EdgeError,
  LEASE_MIGRATION_SQL,
  type LogRecord,
  readBodyBytes,
  readJsonBody,
  verifySignedToken,
  withLease,
} from "../../src/core/index.js";

const SECRET = "test-signing-secret-with-enough-entropy";

async function rejectsWith(promise: Promise<unknown>, code: string, status: number): Promise<EdgeError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof EdgeError, `expected EdgeError ${code}, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected EdgeError ${code}`);
}

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function jsonRequest(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request("https://api.example.com/notes", {
    body,
    // Node needs `duplex` for a streamed request body; Workers ignore it.
    ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    headers: { "Content-Type": "application/json", ...headers },
    method: "POST",
  } as RequestInit);
}

describe("@santi020k/edge/core signed tokens", () => {
  it("round-trips claims and keeps exp separate", async () => {
    const clock = createTestClock();
    const token = await createSignedToken({
      claims: { deviceId: "d-1", groupId: "g-1" },
      now: clock.now,
      purpose: "room",
      secret: SECRET,
      ttlSeconds: 60,
    });
    const result = await verifySignedToken({ now: clock.now, purpose: "room", secret: SECRET, token });
    assert.deepEqual(result, {
      claims: { deviceId: "d-1", groupId: "g-1" },
      exp: Math.floor(clock.now() / 1000) + 60,
      valid: true,
    });
  });

  it("refuses a token signed for another purpose, with another secret, or with edited claims", async () => {
    const token = await createSignedToken({
      claims: { role: "member" },
      purpose: "invite",
      secret: SECRET,
      ttlSeconds: 60,
    });
    assert.deepEqual(await verifySignedToken({ purpose: "oauth-state", secret: SECRET, token }), {
      reason: "invalid",
      valid: false,
    });
    assert.deepEqual(await verifySignedToken({ purpose: "invite", secret: `${SECRET}-other`, token }), {
      reason: "invalid",
      valid: false,
    });
    const [, signature] = token.split(".");
    const forged = `${base64UrlEncode(JSON.stringify({ exp: 4_000_000_000, role: "admin" }))}.${signature}`;
    assert.deepEqual(await verifySignedToken({ purpose: "invite", secret: SECRET, token: forged }), {
      reason: "invalid",
      valid: false,
    });
  });

  it("refuses expired and malformed tokens", async () => {
    const clock = createTestClock();
    const token = await createSignedToken({
      claims: {},
      now: clock.now,
      purpose: "link",
      secret: SECRET,
      ttlSeconds: 30,
    });
    clock.advance(30_000);
    assert.deepEqual(await verifySignedToken({ now: clock.now, purpose: "link", secret: SECRET, token }), {
      reason: "expired",
      valid: false,
    });
    for (const malformed of ["", "abc", "a.b.c", "a b.c", `${"a".repeat(9000)}.b`]) {
      assert.deepEqual(await verifySignedToken({ purpose: "link", secret: SECRET, token: malformed }), {
        reason: "malformed",
        valid: false,
      });
    }
  });

  it("rejects a reserved exp claim, a bad ttl, and an unusable secret or purpose", async () => {
    await assert.rejects(
      createSignedToken({ claims: { exp: 1 }, purpose: "link", secret: SECRET, ttlSeconds: 30 }),
      TypeError,
    );
    await assert.rejects(createSignedToken({ claims: {}, purpose: "link", secret: SECRET, ttlSeconds: 0 }), RangeError);
    await assert.rejects(createSignedToken({ claims: {}, purpose: "link", secret: "", ttlSeconds: 30 }), TypeError);
    await assert.rejects(
      createSignedToken({ claims: {}, purpose: "has space", secret: SECRET, ttlSeconds: 30 }),
      TypeError,
    );
  });

  it("produces the payload.signature shape that edge-r2 tokens already use", async () => {
    const token = await createSignedToken({ claims: { key: "k" }, purpose: "edge-r2", secret: SECRET, ttlSeconds: 30 });
    const [payload] = token.split(".");
    assert.equal(JSON.parse(base64UrlDecodeString(payload ?? "")).key, "k");
  });
});

describe("@santi020k/edge/core request bodies", () => {
  const Note = z.object({ tags: z.array(z.string().min(1)).max(3), title: z.string().min(1) });

  it("parses and validates a JSON body with a Standard Schema", async () => {
    const note = await readJsonBody(jsonRequest(JSON.stringify({ tags: ["a"], title: "Hello" })), { schema: Note });
    assert.deepEqual(note, { tags: ["a"], title: "Hello" });
  });

  it("returns unknown JSON without a schema and accepts extra media types", async () => {
    const parsed = await readJsonBody(
      jsonRequest('{"op":"replace"}', { "Content-Type": "application/merge-patch+json; charset=utf-8" }),
      { contentTypes: ["application/merge-patch+json"] },
    );
    assert.deepEqual(parsed, { op: "replace" });
  });

  it("reports each failure with its own status and code", async () => {
    await rejectsWith(readJsonBody(jsonRequest("{}", { "Content-Type": "text/plain" })), "unsupported_media_type", 415);
    await rejectsWith(
      readJsonBody(new Request("https://api.example.com/", { body: "{}", method: "POST" })),
      "unsupported_media_type",
      415,
    );
    await rejectsWith(readJsonBody(jsonRequest("")), "empty_body", 400);
    await rejectsWith(readJsonBody(jsonRequest("{")), "invalid_json", 400);
    await rejectsWith(readJsonBody(jsonRequest(new Uint8Array([0x7b, 0xff, 0x7d]))), "invalid_json", 400);
    const invalid = await rejectsWith(
      readJsonBody(jsonRequest(JSON.stringify({ tags: ["ok", ""], title: "" })), { schema: Note }),
      "invalid_request",
      400,
    );
    const issues = invalid.details?.issues as { message: string; path: string }[];
    assert.deepEqual(issues.map((issue) => issue.path).sort(), ["tags.1", "title"]);
    assert.equal(invalid.expose, true);
  });

  it("preserves bytes when a producer reuses a single buffer between reads", async () => {
    const buffer = new Uint8Array(1);
    let index = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (index === 3000) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(0));
          buffer[0] = index++ % 256;
          controller.enqueue(buffer);
        },
      },
      { highWaterMark: 0 },
    );
    const bytes = await readBodyBytes(jsonRequest(stream), { maxBytes: 3100 });
    assert.equal(bytes.buffer.byteLength, 3000);
    assert.deepEqual(
      bytes,
      Uint8Array.from({ length: 3000 }, (_, i) => i % 256),
    );
  });

  it("aborts a pending body without retaining the reader or waiting for upstream cleanup", {
    timeout: 2000,
  }, async () => {
    const controller = new AbortController();
    const reason = new Error("client disconnected");
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
        return new Promise<void>(() => {
          /* A second reader has not finished. */
        });
      },
    });
    const request = new Request("https://example.com", {
      method: "POST",
      body: stream,
      duplex: "half",
      signal: controller.signal,
    } as RequestInit);
    const pending = readBodyBytes(request, { timeoutMs: 1000 });
    controller.abort(reason);
    await assert.rejects(pending, (e) => e === reason);
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
  });

  it("does not claim a body after caller cancellation or an invalid deadline", async () => {
    const controller = new AbortController();
    const request = new Request("https://example.com", { method: "POST", body: "test", signal: controller.signal });
    for (const timeoutMs of [0, -1, 0.1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      await assert.rejects(readBodyBytes(request, { timeoutMs }), RangeError);
    }
    controller.abort();
    await assert.rejects(readBodyBytes(request), { name: "AbortError" });
    assert.equal(request.bodyUsed, false);
    assert.equal(request.body?.locked, false);
  });

  it("rejects a partially delivered JSON body with 408 even when cleanup fails", { timeout: 2000 }, async () => {
    let cancelled = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":true}'));
      },
      cancel() {
        cancelled += 1;
        throw new Error("cleanup failed");
      },
    });
    await rejectsWith(readJsonBody(jsonRequest(stream), { timeoutMs: 20 }), "body_timeout", 408);
    assert.equal(cancelled, 1);
    assert.equal(stream.locked, false);
    assert.deepEqual(await readJsonBody(jsonRequest("{}"), { timeoutMs: 1000 }), {});
  });

  it("stops at maxBytes, from Content-Length or while streaming", async () => {
    const declared = await rejectsWith(
      readJsonBody(jsonRequest("{}", { "Content-Length": "2048" }), { maxBytes: 1024 }),
      "body_too_large",
      413,
    );
    assert.deepEqual(declared.details, { maxBytes: 1024 });
    await rejectsWith(
      readJsonBody(jsonRequest(streamOf('{"a":"', "x".repeat(600), "y".repeat(600), '"}')), { maxBytes: 1024 }),
      "body_too_large",
      413,
    );
    const bytes = await readBodyBytes(jsonRequest(streamOf("ab", "cd")), { maxBytes: 4 });
    assert.equal(new TextDecoder().decode(bytes), "abcd");
    await assert.rejects(readBodyBytes(jsonRequest("{}"), { maxBytes: 0 }), RangeError);
  });

  it("rejects previously consumed or locked bodies without taking the reader", async () => {
    const request = jsonRequest("{}");
    const reader = request.body?.getReader();
    assert.ok(reader);
    await rejectsWith(readBodyBytes(request), "invalid_body", 400);
    assert.equal(request.body?.locked, true);
    reader.releaseLock();
    assert.equal(await request.text(), "{}");
    await rejectsWith(readJsonBody(request), "invalid_body", 400);
  });

  it("returns 413 without waiting for the other branch of a cloned request", async () => {
    const request = jsonRequest(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2]));
          controller.close();
        },
      }),
    );
    const copy = request.clone();
    await rejectsWith(readBodyBytes(request, { maxBytes: 1 }), "body_too_large", 413);
    assert.equal(request.body?.locked, false);
    assert.deepEqual(new Uint8Array(await copy.arrayBuffer()), new Uint8Array([1, 2]));
  });

  it("can distinguish a missing upload from an empty stream", async () => {
    const missing = new Request("https://api.example.com/", { method: "POST" });
    await rejectsWith(readBodyBytes(missing, { requireBody: true }), "missing_body", 400);
    const empty = await readBodyBytes(jsonRequest(""), { requireBody: true });
    assert.equal(empty.byteLength, 0);
    await rejectsWith(readJsonBody(jsonRequest(""), { requireBody: true }), "empty_body", 400);
  });

  it("reads a request without a body as empty bytes", async () => {
    const bytes = await readBodyBytes(new Request("https://api.example.com/", { method: "POST" }));
    assert.equal(bytes.byteLength, 0);
  });
});

describe("@santi020k/edge/core blockCrossOriginWrites", () => {
  const build = (options: Parameters<typeof blockCrossOriginWrites>[0] = {}) => {
    const app = new Hono();
    app.onError(createErrorHandler());
    app.use("*", blockCrossOriginWrites(options));
    app.all("*", (context) => context.text("ok"));
    return app;
  };
  const post = (headers: Record<string, string>, body: string | null = "{}", method = "POST") =>
    new Request("https://api.example.com/items", { body, headers, method });
  const codeOf = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;

  it("lets reads through and accepts JSON writes from the API's own and allowed origins", async () => {
    const app = build({ allowedOrigins: ["https://app.example.com/"] });
    assert.equal((await app.request("https://api.example.com/items")).status, 200);
    assert.equal(
      (await app.request(post({ "Content-Type": "application/json", Origin: "https://api.example.com" }))).status,
      200,
    );
    assert.equal(
      (
        await app.request(
          post({ "Content-Type": "application/json; charset=utf-8", Origin: "https://APP.example.com" }),
        )
      ).status,
      200,
    );
  });

  it("refuses writes from other origins and writes without an Origin", async () => {
    const app = build({ allowedOrigins: ["https://app.example.com"] });
    const foreign = await app.request(post({ "Content-Type": "application/json", Origin: "https://evil.example" }));
    assert.equal(foreign.status, 403);
    assert.equal(await codeOf(foreign), "cross_origin_request");
    const missing = await app.request(post({ "Content-Type": "application/json" }));
    assert.equal(missing.status, 403);
    assert.equal(await codeOf(missing), "origin_required");
    const crossSite = await build({ allowMissingOrigin: true }).request(
      post({ "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" }),
    );
    assert.equal(await codeOf(crossSite), "cross_origin_request");
  });

  it("lets native clients without an Origin write when allowMissingOrigin is on", async () => {
    const response = await build({ allowMissingOrigin: true }).request(post({ "Content-Type": "application/json" }));
    assert.equal(response.status, 200);
  });

  it("requires a JSON body by default, except for writes without a body", async () => {
    const app = build();
    const form = await app.request(post({ "Content-Type": "text/plain", Origin: "https://api.example.com" }, "x"));
    assert.equal(form.status, 415);
    assert.equal(await codeOf(form), "unsupported_media_type");
    const untyped = await app.request(post({ Origin: "https://api.example.com" }, "x"));
    assert.equal(untyped.status, 415);
    assert.equal((await app.request(post({ Origin: "https://api.example.com" }, null, "DELETE"))).status, 200);
    const uploads = build({ contentTypes: false });
    assert.equal(
      (await uploads.request(post({ "Content-Type": "image/png", Origin: "https://api.example.com" }, "x"))).status,
      200,
    );
  });

  it("refuses wildcard and null origins in its configuration", () => {
    assert.throws(() => blockCrossOriginWrites({ allowedOrigins: ["*"] }));
    assert.throws(() => blockCrossOriginWrites({ allowedOrigins: ["null"] }));
  });
});

describe("@santi020k/edge/core scheduled jobs", () => {
  const controller = (cron: string, scheduledTime = Date.UTC(2026, 11, 18, 5, 0, 0)) => ({ cron, scheduledTime });
  const ctx = { waitUntil: () => undefined };

  it("runs the jobs that a trigger selects, by cron or by matches", async () => {
    const ran: string[] = [];
    const records: LogRecord[] = [];
    const handler = createScheduledHandler<{ label: string }>({
      jobs: [
        { crons: ["*/5 * * * *"], name: "sync", run: ({ env }) => void ran.push(`sync:${env.label}`) },
        {
          matches: ({ scheduledTime }) => scheduledTime.getUTCHours() === 5,
          name: "daily",
          run: ({ cron }) => void ran.push(`daily:${cron}`),
        },
      ],
      logger: createLogger({ service: "test", sink: (record) => records.push(record) }),
    });
    await handler(controller("0 * * * *"), { label: "a" }, ctx);
    await handler(controller("*/5 * * * *", Date.UTC(2026, 11, 18, 6)), { label: "b" }, ctx);
    assert.deepEqual(ran, ["daily:0 * * * *", "sync:b"]);
    assert.deepEqual(
      records.map((record) => [record.event, record.fields?.job]),
      [
        ["scheduled_job_completed", "daily"],
        ["scheduled_job_completed", "sync"],
      ],
    );
  });

  it("keeps running after a failed job, then rejects so the invocation counts as failed", async () => {
    const ran: string[] = [];
    const records: LogRecord[] = [];
    const handler = createScheduledHandler({
      jobs: [
        {
          crons: ["0 5 * * *"],
          name: "first",
          run: () => {
            throw new Error("upstream returned 503");
          },
        },
        { crons: ["0 5 * * *"], name: "second", run: () => void ran.push("second") },
      ],
      logger: createLogger({ service: "test", sink: (record) => records.push(record) }),
    });
    await assert.rejects(handler(controller("0 5 * * *"), {}, ctx), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.message, /first/u);
      return true;
    });
    assert.deepEqual(ran, ["second"]);
    const failed = records.find((record) => record.event === "scheduled_job_failed");
    assert.equal(failed?.level, "error");
    assert.equal(failed?.fields?.errorMessage, "upstream returned 503");
  });

  it("rejects a trigger that runs no job, and invalid job lists", async () => {
    const handler = createScheduledHandler({ jobs: [{ crons: ["0 5 * * *"], name: "only", run: () => undefined }] });
    await assert.rejects(
      handler(controller("15 * * * *"), {}, ctx),
      /No scheduled job runs for cron "15 \* \* \* \*"/u,
    );
    assert.throws(() => createScheduledHandler({ jobs: [{ name: "lost", run: () => undefined }] }), TypeError);
    assert.throws(
      () =>
        createScheduledHandler({
          jobs: [
            { crons: ["* * * * *"], name: "same", run: () => undefined },
            { crons: ["* * * * *"], name: "same", run: () => undefined },
          ],
        }),
      TypeError,
    );
  });
});

describe("@santi020k/edge/core D1 leases", () => {
  const setup = async () => {
    const db = createMockD1Database();
    await db.exec(LEASE_MIGRATION_SQL);
    return { clock: createTestClock(), db };
  };

  it("lets one holder at a time take a lease, until it is released", async () => {
    const { clock, db } = await setup();
    const first = await acquireLease(db, { name: "cron:sync", now: clock.now, ttlSeconds: 60 });
    assert.ok(first);
    assert.equal(first.expiresAt, clock.now() + 60_000);
    assert.equal(await acquireLease(db, { name: "cron:sync", now: clock.now, ttlSeconds: 60 }), null);
    assert.ok(await acquireLease(db, { name: "cron:other", now: clock.now, ttlSeconds: 60 }));
    assert.equal(await first.release(), true);
    assert.ok(await acquireLease(db, { name: "cron:sync", now: clock.now, ttlSeconds: 60 }));
  });

  it("hands a lapsed lease to the next caller, and the old holder can no longer renew or release it", async () => {
    const { clock, db } = await setup();
    const stale = await acquireLease(db, { name: "release", now: clock.now, ttlSeconds: 30 });
    assert.ok(stale);
    clock.advance(10_000);
    assert.equal(await stale.renew(30), true);
    assert.equal(stale.expiresAt, clock.now() + 30_000);
    clock.advance(30_000);
    const next = await acquireLease(db, { name: "release", now: clock.now, ttlSeconds: 30 });
    assert.ok(next);
    assert.equal(await stale.renew(), false);
    assert.equal(await stale.release(), false);
    assert.equal(await acquireLease(db, { name: "release", now: clock.now, ttlSeconds: 30 }), null);
  });

  it("runs a task under the lease and always releases it", async () => {
    const { clock, db } = await setup();
    const result = await withLease(db, { name: "job", now: clock.now, ttlSeconds: 60 }, async (lease) => {
      assert.deepEqual(await withLease(db, { name: "job", now: clock.now, ttlSeconds: 60 }, () => "nested"), {
        acquired: false,
      });
      return lease.name;
    });
    assert.deepEqual(result, { acquired: true, value: "job" });
    await assert.rejects(
      withLease(db, { name: "job", now: clock.now, ttlSeconds: 60 }, () => {
        throw new Error("task failed");
      }),
      /task failed/u,
    );
    assert.ok(await acquireLease(db, { name: "job", now: clock.now, ttlSeconds: 60 }));
  });

  it("validates lease names and durations", async () => {
    const { db } = await setup();
    await assert.rejects(acquireLease(db, { name: "", ttlSeconds: 60 }), TypeError);
    await assert.rejects(acquireLease(db, { name: "x", ttlSeconds: 1.5 }), RangeError);
  });
});
