import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { applyMockMigration, type D1DatabaseLike } from "./d1.js";

export interface D1Migration {
  /** File name as Wrangler records it, such as `0001_init.sql`. */
  name: string;
  sql: string;
}

const MIGRATIONS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS d1_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
)`;

/**
 * Reads `*.sql` files from a Wrangler migrations directory in name order, the order `wrangler d1 migrations apply`
 * uses.
 */
export async function readD1Migrations(directory: string | URL): Promise<D1Migration[]> {
  const path = typeof directory === "string" ? directory : fileURLToPath(directory);
  const names = (await readdir(path)).filter((name) => name.endsWith(".sql")).sort();
  return Promise.all(names.map(async (name) => ({ name, sql: await readFile(join(path, name), "utf8") })));
}

/**
 * Applies migrations the way `wrangler d1 migrations apply` does: in order, skipping names already recorded in
 * `d1_migrations`, and recording each one after it succeeds. Returns the names applied by this call, so running it
 * twice also proves the migrations are idempotent where that matters.
 */
export async function applyD1Migrations(
  db: D1DatabaseLike,
  migrations: readonly (D1Migration | string)[],
): Promise<string[]> {
  await db.exec(MIGRATIONS_TABLE_SQL.replace(/\s+/gu, " "));
  return applyInOrder(db, migrations, async ({ name, sql }) => {
    if (applyMockMigration(db, sql, RECORD_SQL, name)) return;
    await db.exec(sql);
    await db.prepare(RECORD_SQL).bind(name).run();
  });
}

const RECORD_SQL = "INSERT INTO d1_migrations (name) VALUES (?)";

interface MigrationLookup {
  prepare(sql: string): { bind(name: string): { first(): Promise<unknown> } };
}

interface MigrationStatement<T> {
  bind(name: string): T;
  first(): Promise<unknown>;
  run(): Promise<unknown>;
}

export interface MiniflareMigrationDatabase<T extends MigrationStatement<T>> {
  prepare(sql: string): T;
  batch(statements: T[]): Promise<unknown>;
}

/**
 * Run each complete SQL file and its tracking row together on a local Miniflare
 * D1 binding. Its exec() treats each newline as a statement boundary.
 */
export async function applyMiniflareMigrations<T extends MigrationStatement<T>>(
  db: MiniflareMigrationDatabase<T>,
  migrations: readonly (D1Migration | string)[],
): Promise<string[]> {
  await db.prepare(MIGRATIONS_TABLE_SQL).run();
  return applyInOrder(db, migrations, async ({ name, sql }) => {
    await db.batch([db.prepare(sql), db.prepare(RECORD_SQL).bind(name)]);
  });
}

async function applyInOrder(
  db: MigrationLookup,
  migrations: readonly (D1Migration | string)[],
  apply: (migration: D1Migration) => Promise<void>,
): Promise<string[]> {
  const applied: string[] = [];
  for (const [index, migration] of migrations.entries()) {
    const { name, sql } =
      typeof migration === "string" ? { name: `${String(index + 1).padStart(4, "0")}.sql`, sql: migration } : migration;
    // biome-ignore lint/performance/noAwaitInLoops: migrations depend on the ones before them, so they apply in order.
    const existing = await db.prepare("SELECT 1 AS found FROM d1_migrations WHERE name = ?").bind(name).first();
    if (existing) {
      continue;
    }
    await apply({ name, sql });
    applied.push(name);
  }
  return applied;
}
