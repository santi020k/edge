import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFetchMock, createMockD1Database, createMockR2Bucket, createTestClock } from "../src/index.js";

describe("@santi020k/edge-testing", () => {
  it("executes real SQLite statements through the D1 mock", async () => {
    const db = createMockD1Database();
    try {
      await db.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
      await db.prepare("INSERT INTO notes (id, body) VALUES (?, ?)").bind("n1", "hello").run();
      const row = await db
        .prepare("SELECT id, body FROM notes WHERE id = ?")
        .bind("n1")
        .first<{ body: string; id: string }>();
      assert.deepEqual(row, { body: "hello", id: "n1" });
      const bodyOnly = await db.prepare("SELECT body FROM notes WHERE id = ?").bind("n1").first<string>("body");
      assert.equal(bodyOnly, "hello");
    } finally {
      db.close();
    }
  });

  it("stores, lists, paginates, and deletes R2 objects", async () => {
    const clock = createTestClock();
    const bucket = createMockR2Bucket(() => clock.date());
    await bucket.put("uploads/a.txt", "alpha", { httpMetadata: { contentType: "text/plain" } });
    await bucket.put("uploads/b.txt", "beta");

    const listed = await bucket.list({ limit: 1, prefix: "uploads/" });
    assert.equal(listed.truncated, true);
    assert.equal(listed.objects[0]?.key, "uploads/a.txt");

    const loaded = await bucket.get("uploads/a.txt");
    assert.equal(await loaded?.text(), "alpha");
    await bucket.delete("uploads/a.txt");
    assert.equal(await bucket.head("uploads/a.txt"), null);
  });

  it("lists R2 keys in binary order like Cloudflare R2", async () => {
    const bucket = createMockR2Bucket();
    for (const key of ["b", "B", "a", "_", "A"]) {
      await bucket.put(key, key);
    }
    const listed = await bucket.list();
    assert.deepEqual(
      listed.objects.map((object) => object.key),
      ["A", "B", "_", "a", "b"],
    );
  });

  it("rolls back D1 batches atomically when a statement fails", async () => {
    const db = createMockD1Database();
    try {
      await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
      await assert.rejects(
        db.batch([db.prepare("INSERT INTO t (id) VALUES (?)").bind(1), db.prepare("INSERT INTO t (id) VALUES (1)")]),
      );
      const count = await db.prepare("SELECT COUNT(*) AS n FROM t").first<number>("n");
      assert.equal(count, 0);
    } finally {
      db.close();
    }
  });

  it("skips an already cancelled fetch and leaves no recorded call", async () => {
    const mock = createFetchMock(() => assert.fail("unexpected call"));
    const reason = new Error("navigation");
    await assert.rejects(mock.fetch("https://example.com", { signal: AbortSignal.abort(reason) }), (e) => e === reason);
    assert.deepEqual(mock.calls, []);
  });

  it("cancels an unfinished upload before dispatch", { timeout: 2000 }, async () => {
    const mock = createFetchMock(() => assert.fail("unexpected call"));
    const controller = new AbortController();
    const reason = new Error("upload cancelled");
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const pending = mock.fetch("https://example.com", {
      body: stream,
      duplex: "half",
      method: "POST",
      signal: controller.signal,
    } as RequestInit);
    controller.abort(reason);
    await assert.rejects(pending, (e) => e === reason);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(stream.locked, false);
    assert.equal(cancelled, true);
    assert.deepEqual(mock.calls, []);
  });

  it("preserves dispatched calls and cancels a late response", { timeout: 2000 }, async () => {
    let reply: (r: Response) => void = () => assert.fail("no call");
    const mock = createFetchMock(
      () =>
        new Promise<Response>((resolve) => {
          reply = resolve;
        }),
    );
    const controller = new AbortController();
    const pending = mock.fetch("https://example.com", { signal: controller.signal });
    assert.equal(mock.calls.length, 1);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    let cancelled = false;
    reply(
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
      ),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(cancelled, true);
    assert.equal(mock.calls.length, 1);
    mock.reset();
    assert.equal(mock.calls.length, 0);
  });

  it("applies init overrides when fetch receives a Request", async () => {
    const mock = createFetchMock(() => new Response("ok"));
    await mock.fetch(new Request("https://example.com/a"), { body: "payload", method: "POST" });
    assert.equal(mock.calls[0]?.method, "POST");
    assert.equal(mock.calls[0]?.body, "payload");
  });

  it("records fetch calls and controls clock time", async () => {
    const clock = createTestClock(1_000);
    assert.equal(clock.advance(500), 1_500);
    const mock = createFetchMock((req) => Response.json({ echo: req.body, ok: true }));
    const res = await mock.fetch("https://example.com/hook", { body: "ping", method: "POST" });
    assert.equal(res.status, 200);
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0]?.body, "ping");
  });
});
