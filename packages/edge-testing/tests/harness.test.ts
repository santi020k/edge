import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  applyD1Migrations,
  createEs256TestSigner,
  createFetchMock,
  createMockD1Database,
  createMockDurableObjectState,
  createMockKvNamespace,
  createTestClock,
  mockResendEmails,
  mockTurnstileSiteverify,
  readD1Migrations,
} from "../src/index.js";

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/gu, "+").replace(/_/gu, "/");
  return Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), (character) =>
    character.charCodeAt(0),
  );
}

describe("@santi020k/edge-testing harness helpers", () => {
  it("applies Wrangler-style migrations once, in name order", async () => {
    const directory = await mkdtemp(join(tmpdir(), "edge-migrations-"));
    const db = createMockD1Database();
    try {
      await writeFile(join(directory, "0002_add_title.sql"), "ALTER TABLE notes ADD COLUMN title TEXT;");
      await writeFile(join(directory, "0001_init.sql"), "CREATE TABLE notes (id TEXT PRIMARY KEY);");
      await writeFile(join(directory, "README.md"), "not a migration");

      const migrations = await readD1Migrations(directory);
      assert.deepEqual(
        migrations.map((migration) => migration.name),
        ["0001_init.sql", "0002_add_title.sql"],
      );
      assert.deepEqual(await applyD1Migrations(db, migrations), ["0001_init.sql", "0002_add_title.sql"]);
      assert.deepEqual(await applyD1Migrations(db, migrations), []);

      await db.prepare("INSERT INTO notes (id, title) VALUES (?, ?)").bind("n1", "hello").run();
      const recorded = await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>();
      assert.deepEqual(
        recorded.results.map((row) => row.name),
        ["0001_init.sql", "0002_add_title.sql"],
      );

      assert.deepEqual(await applyD1Migrations(db, ["CREATE TABLE tags (id TEXT)"]), ["0001.sql"]);
    } finally {
      db.close();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("models KV expiry, validation, and pagination against a test clock", async () => {
    const clock = createTestClock();
    const kv = createMockKvNamespace({ now: clock.now });

    await kv.put("session:a", "1", { expirationTtl: 60 });
    await kv.put("session:b", "2", { metadata: { owner: "u1" } });
    await kv.put("other", "3");
    assert.equal(await kv.get("session:a"), "1");

    const firstPage = await kv.list({ limit: 1, prefix: "session:" });
    assert.equal(firstPage.list_complete, false);
    assert.equal(firstPage.keys[0]?.name, "session:a");
    const secondPage = await kv.list({ cursor: firstPage.cursor ?? "", prefix: "session:" });
    assert.deepEqual(secondPage.keys, [{ metadata: { owner: "u1" }, name: "session:b" }]);
    assert.equal(secondPage.list_complete, true);

    clock.advance(60_000);
    assert.equal(await kv.get("session:a"), null);
    assert.deepEqual(kv.dump(), { other: "3", "session:b": "2" });

    await assert.rejects(kv.put("short", "x", { expirationTtl: 30 }), RangeError);
    await assert.rejects(kv.put("past", "x", { expiration: Math.floor(clock.now() / 1000) + 10 }), RangeError);
    await assert.rejects(async () => kv.get(""), TypeError);
    await kv.delete("other");
    assert.equal(await kv.get("other"), null);
  });

  it("clones Durable Object storage values and tracks one alarm", async () => {
    const state = createMockDurableObjectState({ name: "room-1" });
    const value = { count: 1 };
    await state.storage.put("bucket", value);
    value.count = 99;
    assert.deepEqual(await state.storage.get("bucket"), { count: 1 });
    assert.equal(state.id.toString(), "room-1");

    await state.storage.setAlarm(new Date(5000));
    assert.equal(await state.storage.getAlarm(), 5000);
    await state.storage.deleteAlarm();
    assert.equal(await state.storage.getAlarm(), null);

    assert.equal(await state.blockConcurrencyWhile(() => Promise.resolve("ready")), "ready");
    assert.equal(await state.storage.delete("bucket"), true);
    await state.storage.put("a", 1);
    await state.storage.deleteAll();
    assert.deepEqual(state.dump(), {});
  });

  it("answers Turnstile and Resend calls and rejects unexpected endpoints", async () => {
    const turnstile = createFetchMock(mockTurnstileSiteverify({ hostname: "app.example.com" }));
    const passed = await turnstile.fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      body: "secret=s&response=t",
      method: "POST",
    });
    assert.deepEqual(await passed.json(), { "error-codes": [], hostname: "app.example.com", success: true });
    assert.equal((await turnstile.fetch("https://example.com/")).status, 404);

    const rejected = createFetchMock(mockTurnstileSiteverify({ success: false }));
    const body = (await (
      await rejected.fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST" })
    ).json()) as { "error-codes": string[]; success: boolean };
    assert.deepEqual(body, { "error-codes": ["invalid-input-response"], success: false });

    const resend = mockResendEmails();
    const resendFetch = createFetchMock(resend.handler);
    const unauthorized = await resendFetch.fetch("https://api.resend.com/emails", { body: "{}", method: "POST" });
    assert.equal(unauthorized.status, 401);
    const accepted = await resendFetch.fetch("https://api.resend.com/emails", {
      body: JSON.stringify({ subject: "Hi", to: ["a@example.com"] }),
      headers: { Authorization: "Bearer re_test" },
      method: "POST",
    });
    assert.deepEqual(await accepted.json(), { id: "email_1" });
    assert.deepEqual(resend.sent, [{ subject: "Hi", to: ["a@example.com"] }]);

    const failing = createFetchMock(mockResendEmails({ failWith: 503 }).handler);
    const failed = await failing.fetch("https://api.resend.com/emails", {
      body: "{}",
      headers: { Authorization: "Bearer re_test" },
      method: "POST",
    });
    assert.equal(failed.status, 503);
  });

  it("signs compact ES256 JWS that verify with the exported public key", async () => {
    const signer = await createEs256TestSigner();
    const jws = await signer.sign({ productId: "pro.monthly" }, { kid: "test" });
    const [header = "", payload = "", signature = ""] = jws.split(".");
    assert.deepEqual(JSON.parse(new TextDecoder().decode(base64UrlToBytes(header))), { alg: "ES256", kid: "test" });
    assert.deepEqual(JSON.parse(new TextDecoder().decode(base64UrlToBytes(payload))), { productId: "pro.monthly" });

    const verified = await crypto.subtle.verify(
      { hash: "SHA-256", name: "ECDSA" },
      signer.publicKey,
      base64UrlToBytes(signature),
      new TextEncoder().encode(`${header}.${payload}`),
    );
    assert.equal(verified, true);
  });
});
