import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it as test } from "node:test";
import { pathToFileURL } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyMiniflareMigrations, readD1Migrations } from "../src/index.js";

test("applies complete SQL files once in local D1, including multiline statements and literal semicolons", async (t) => {
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      d1Databases: ["DB"],
      modules: true,
      script: "export default { fetch() { return new Response('test'); } }",
    }),
  );
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB");
  const directory = await mkdtemp(join(tmpdir(), "edge SQL "));
  t.after(() => rm(directory, { force: true, recursive: true }));
  await writeFile(
    join(directory, "0001_init.sql"),
    "CREATE TABLE notes (\n  id INTEGER PRIMARY KEY,\n  title TEXT NOT NULL\n);\nINSERT INTO notes VALUES (1, 'a;b');",
  );
  await writeFile(join(directory, "0002_update.sql"), "UPDATE notes SET title = title || '!' WHERE id = 1;");
  const migrations = await readD1Migrations(pathToFileURL(directory));
  assert.deepEqual(await applyMiniflareMigrations(db, migrations), ["0001_init.sql", "0002_update.sql"]);
  assert.deepEqual(await applyMiniflareMigrations(db, migrations), []);
  assert.equal(await db.prepare("SELECT title FROM notes").first("title"), "a;b!");

  const name = "0003_failed.sql";
  const sql = "UPDATE notes SET title = 'changed'; INSERT INTO notes VALUES (1, 'duplicate');";
  await assert.rejects(applyMiniflareMigrations(db, [{ name, sql }]));
  assert.equal(await db.prepare("SELECT title FROM notes").first("title"), "a;b!");
  assert.equal(await db.prepare("SELECT 1 FROM d1_migrations WHERE name = ?").bind(name).first(), null);
  const retry = { name, sql: "INSERT INTO notes VALUES (2, 'retry');" };
  assert.deepEqual(await applyMiniflareMigrations(db, [retry]), [name]);
});
