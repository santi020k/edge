import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { applyD1Migrations, createMockD1Database, createTestClock } from "@santi020k/edge-testing";
import { Hono } from "hono";
import {
  createD1SchemaProbe,
  createErrorHandler,
  createHealthRoute,
  createLogger,
  createSortableId,
  EdgeError,
  type LogRecord,
  parseEnvFile,
  parseSortableId,
  requestIdMiddleware,
  requestLogger,
} from "../../src/core/index.js";

const run = promisify(execFile);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
const cliPath = join(packageRoot, manifest.bin["edge-preflight"]);

describe("@santi020k/edge/core sortable IDs", () => {
  it("creates prefixed, time-ordered IDs and reads their time back", () => {
    const clock = createTestClock(Date.UTC(2026, 11, 18));
    const first = createSortableId({ now: clock.now, prefix: "usr" });
    clock.advance(1);
    const second = createSortableId({ now: clock.now, prefix: "usr" });

    assert.match(first, /^usr_[\da-z]{26}$/u);
    assert.doesNotMatch(first.slice("usr_".length), /i|l|o|u/u, "the base32 alphabet skips easily confused letters");
    assert.ok(first < second);
    assert.deepEqual(parseSortableId(first), { createdAt: new Date(Date.UTC(2026, 11, 18)), prefix: "usr" });
    assert.equal(parseSortableId(createSortableId())?.prefix, undefined);
    assert.notEqual(createSortableId({ now: clock.now }), createSortableId({ now: clock.now }));
  });

  it("rejects invalid prefixes, times, and foreign values", () => {
    assert.throws(() => createSortableId({ prefix: "User" }), RangeError);
    assert.throws(() => createSortableId({ prefix: "a_b" }), RangeError);
    assert.throws(() => createSortableId({ now: () => -1 }), RangeError);
    assert.throws(() => createSortableId({ now: () => 2 ** 48 }), RangeError);
    for (const value of [
      "",
      "usr_",
      "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "usr_01arz3ndektsv4rrffq69g5fai",
      "8zzzzzzzzzzzzzzzzzzzzzzzzz",
    ]) {
      assert.equal(parseSortableId(value), null, value);
    }
  });
});

describe("@santi020k/edge/core request logging", () => {
  it("logs method, path, status, duration, and request ID without the query string", async () => {
    const records: LogRecord[] = [];
    const logger = createLogger({ service: "api", sink: (record) => records.push(record) });
    const clock = createTestClock();
    const app = new Hono();
    app.onError(createErrorHandler());
    app.use("*", requestLogger({ logger, now: clock.now, skip: (context) => context.req.path === "/health" }));
    app.use("*", requestIdMiddleware());
    app.get("/ok", (context) => {
      clock.advance(25);
      return context.text("ok");
    });
    app.get("/missing", () => {
      throw new EdgeError("Not here", { code: "missing", status: 404 });
    });
    app.get("/broken", () => {
      throw new Error("database password leaked in message");
    });
    app.get("/health", (context) => context.text("ok"));

    await app.request("/ok?token=secret-value", { headers: { "CF-Ray": "8f00-IAD", "X-Request-Id": "req-123456" } });
    await app.request("/missing");
    await app.request("/broken");
    await app.request("/health");

    assert.equal(records.length, 3);
    const [ok, missing, broken] = records;
    assert.equal(ok?.level, "info");
    assert.deepEqual(ok?.fields, {
      cfRay: "8f00-IAD",
      durationMs: 25,
      method: "GET",
      path: "/ok",
      requestId: "req-123456",
      status: 200,
    });
    assert.equal(missing?.level, "warn");
    assert.equal(missing?.fields?.status, 404);
    assert.equal(broken?.level, "error");
    assert.equal(broken?.fields?.status, 500);
    assert.doesNotMatch(JSON.stringify(records), /secret-value|password/u);
  });

  it("logs a thrown error as status 500 when no error handler is registered", async () => {
    const records: LogRecord[] = [];
    const logger = createLogger({ service: "api", sink: (record) => records.push(record) });
    const middleware = requestLogger({ logger });
    const context = {
      req: {
        header: () => undefined,
        method: "POST",
        raw: new Request("https://api.example.com/x"),
        url: "https://api.example.com/x",
      },
      res: new Response(null),
    } as unknown as Parameters<typeof middleware>[0];

    await assert.rejects(
      middleware(context, () => Promise.reject(new Error("boom"))),
      /boom/u,
    );
    assert.equal(records[0]?.fields?.status, 500);
    assert.equal(records[0]?.level, "error");
  });
});

describe("@santi020k/edge/core D1 schema probe", () => {
  it("reports missing tables and unapplied migrations until the schema matches", async () => {
    const db = createMockD1Database();
    try {
      const app = new Hono();
      const probe = createD1SchemaProbe({
        database: db,
        migration: "0002_invoices.sql",
        tables: ["accounts", "invoices"],
      });
      app.get("/health", createHealthRoute({ checks: { database: probe }, service: "api", version: "1.0.0" }));

      const before = await app.request("/health");
      assert.equal(before.status, 503);
      const beforeBody = (await before.json()) as { checks: { database: { detail: string } } };
      assert.equal(
        beforeBody.checks.database.detail,
        "missing tables: accounts, invoices; migration not applied: 0002_invoices.sql",
      );

      await applyD1Migrations(db, [{ name: "0001_accounts.sql", sql: "CREATE TABLE accounts (id TEXT PRIMARY KEY);" }]);
      assert.deepEqual(await probe({} as never), {
        detail: "missing tables: invoices; migration not applied: 0002_invoices.sql",
        ok: false,
      });

      await applyD1Migrations(db, [
        { name: "0001_accounts.sql", sql: "CREATE TABLE accounts (id TEXT PRIMARY KEY);" },
        { name: "0002_invoices.sql", sql: "CREATE TABLE invoices (id TEXT PRIMARY KEY);" },
      ]);
      const after = await app.request("/health");
      assert.equal(after.status, 200);

      const fromContext = new Hono<{ Bindings: { DB: typeof db } }>();
      fromContext.get(
        "/health",
        createHealthRoute({
          checks: { database: createD1SchemaProbe({ database: (context) => context.env.DB, tables: ["invoices"] }) },
          service: "api",
          version: "1.0.0",
        }),
      );
      assert.equal((await fromContext.request("/health", {}, { DB: db })).status, 200);
    } finally {
      db.close();
    }
  });

  it("rejects probes without checks and unsafe table names", () => {
    const database = createMockD1Database();
    try {
      assert.throws(() => createD1SchemaProbe({ database }), RangeError);
      assert.throws(() => createD1SchemaProbe({ database, tables: ["users; DROP TABLE users"] }), RangeError);
      assert.throws(() => createD1SchemaProbe({ database, migration: "0001.sql", migrationsTable: "a-b" }), RangeError);
    } finally {
      database.close();
    }
  });
});

describe("@santi020k/edge/core preflight", () => {
  it("parses dotenv files without echoing malformed lines", () => {
    const parsed = parseEnvFile(
      [
        "# Local secrets",
        "AUTH_SECRET=abc123 # trailing comment",
        "export RESEND_API_KEY = 're_#not_a_comment'",
        'GREETING="line one\\nline \\"two\\""',
        "EMPTY=",
        "",
      ].join("\n"),
    );
    assert.deepEqual(parsed, {
      AUTH_SECRET: "abc123",
      EMPTY: "",
      GREETING: 'line one\nline "two"',
      RESEND_API_KEY: "re_#not_a_comment",
    });

    assert.throws(
      () => parseEnvFile("ok=1\nsk_live_supersecret"),
      (error: unknown) => {
        assert.ok(error instanceof SyntaxError);
        assert.equal(error.message, "Expected KEY=value on line 2");
        return true;
      },
    );
    assert.throws(() => parseEnvFile('TOKEN="unterminated'), /line 1/u);
    assert.throws(() => parseEnvFile("TOKEN='a' b"), /line 1/u);
  });

  it("runs the edge-preflight CLI against a schema module and env files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "edge-preflight-"));
    try {
      const zodUrl = import.meta.resolve("zod");
      await writeFile(
        join(directory, "env.mjs"),
        `import { z } from ${JSON.stringify(zodUrl)};
export const envSchema = z.object({ AUTH_SECRET: z.string().min(32), APP_ORIGIN: z.url() });`,
      );
      await writeFile(
        join(directory, ".dev.vars"),
        "AUTH_SECRET=too-short-secret\nAPP_ORIGIN=https://app.example.com\n",
      );
      const schema = join(directory, "env.mjs");
      const envFile = join(directory, ".dev.vars");

      const invalid = await run(process.execPath, [
        cliPath,
        "--schema",
        schema,
        "--env-file",
        envFile,
        "--ignore-process-env",
      ]).catch((error: { code: number; stderr: string }) => error);
      assert.equal((invalid as { code: number }).code, 1);
      assert.match((invalid as { stderr: string }).stderr, /AUTH_SECRET/u);
      assert.doesNotMatch((invalid as { stderr: string }).stderr, /too-short-secret/u);

      const valid = await run(process.execPath, [cliPath, "--schema", schema, "--env-file", envFile, "--json"], {
        env: { ...process.env, AUTH_SECRET: "x".repeat(32) },
      });
      assert.deepEqual(JSON.parse(valid.stdout), { issues: [], ok: true, service: "worker" });

      const unusable = await run(process.execPath, [cliPath, "--schema", envFile]).catch(
        (error: { code: number; stderr: string }) => error,
      );
      assert.equal((unusable as { code: number }).code, 2);

      const usage = await run(process.execPath, [cliPath]).catch((error: { code: number; stderr: string }) => error);
      assert.equal((usage as { code: number }).code, 2);
      assert.match((usage as { stderr: string }).stderr, /Usage: edge-preflight/u);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("runs a standalone schema and keeps exceptions from user code out of CLI diagnostics", async () => {
    const directory = await mkdtemp(join(tmpdir(), "edge-preflight-"));
    try {
      const schema = join(directory, "env.mjs");
      const args = [cliPath, "--schema", schema, "--json"];
      const env = { TOKEN: "private-test-value" };
      await writeFile(schema, "export default { safeParse(data) { return { data, success: true }; } };");
      const valid = await run(process.execPath, args, { env });
      assert.deepEqual(JSON.parse(valid.stdout), { issues: [], ok: true, service: "worker" });

      await writeFile(schema, "throw new Error(process.env.TOKEN);");
      await assert.rejects(run(process.execPath, args, { env }), {
        code: 2,
        stderr: `[preflight] Could not load the schema module ${schema}\n`,
        stdout: "",
      });
      await writeFile(schema, "export default { safeParse(data) { throw new Error(data.TOKEN); } };");
      await assert.rejects(run(process.execPath, args, { env }), {
        code: 2,
        stderr: "[preflight] Schema validation failed. Check the schema's synchronous safeParse implementation.\n",
        stdout: "",
      });
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });
});
