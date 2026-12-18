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
