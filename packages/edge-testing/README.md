<p align="center">
  <a href="https://edge.santi020k.com/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/santi020k/edge/main/docs/assets/readme/workspace-dark.svg">
      <img src="https://raw.githubusercontent.com/santi020k/edge/main/docs/assets/readme/workspace-light.svg" alt="Edge by santi020k — Shared edge policy. App-owned state." width="1200">
    </picture>
  </a>
</p>

# `@santi020k/edge-testing`

Node.js 22.23.4+ test fixtures for Cloudflare Workers and Hono code. Install the fixtures on their
own or as a development dependency alongside `@santi020k/edge`. They use `node:sqlite` and
`node:fs` and have no runtime package dependencies. A standalone test project can omit Hono,
Zod and the Edge runtime. Keep imports in Node tests so the Worker stays portable.

Edge and Edge Testing share a release version. When a project uses both, update both together.
The separate install lets a production deployment omit all test code.

- `createMockD1Database()`: Real in-memory SQLite database (`node:sqlite`) behind a D1-shaped API: `prepare`, `bind`, `first`, `all`, `run`, `batch` (wrapped in a transaction), and `exec`. Call `close()` when done.
- `createMockR2Bucket()`: In-memory bucket with `put`, `get`, `head`, `delete`, `list` (prefix, limit, cursor; binary key order), HTTP/custom metadata, SHA-256-derived ETags, and `setUploadedAt` for age-based tests.
- `createFetchMock(handler)`: A `fetch` replacement that records each dispatched request (`method`, `url`, lowercase `headers`, text `body`, and raw `bodyBytes`) in `calls` and answers with your single handler function.
- `createTestClock()`: Deterministic clock (`now`, `date`, `advance`, `set`) for rate-limit windows, replay checks, and token expiry.
- `readD1Migrations(dir)` and `applyD1Migrations(db, migrations)`: Apply a Wrangler `migrations/` directory (or inline SQL) to the mock D1 the way `wrangler d1 migrations apply` does, in name order and once each, recording names in `d1_migrations`.
- `createMockKvNamespace({ now })`: In-memory KV with `get`, `put` (`expirationTtl`, `expiration`, `metadata`), `delete`, and paginated `list`, enforcing KV's key-size and 60-second minimum expiry rules against your clock. `dump()` returns the live entries.
- `createMockDurableObjectState()`: Durable Object state with structured-clone `storage` (`get`, `put`, `delete`, `deleteAll`) and one alarm slot (`setAlarm`, `getAlarm`, `deleteAlarm`), for unit-testing Durable Object classes.
- `mockTurnstileSiteverify(options)` and `mockResendEmails()`: Ready-made `createFetchMock` handlers for Turnstile `siteverify` and Resend `POST /emails`. Both answer 404 to any other URL, so unexpected calls fail loudly; `mockResendEmails().sent` holds the parsed request bodies.
- `createEs256TestSigner()`: A P-256 key pair that signs compact ES256 JWS (for verifiers given `publicKey`) and exposes `privateKeyPem` (PKCS#8 PEM) for APNs and App Store Connect tests.
- `createRs256TestSigner({ kid })`: A 2048-bit RSA key pair with `jwks()`, `publicJwk`, `privateKeyPem`, and `sign()` for testing Cloudflare Access, Google Pub/Sub, Sign in with Apple, `verifyJwksJwt`, and Google service account assertions.
- `createVapidTestKeyPair()` and `createWebPushTestSubscription({ endpoint })`: Real P-256 VAPID keys and a browser push subscription fixture with RFC 8291 `aes128gcm` `decrypt` / `decryptText` helpers.

## Install

Run `npm install -D @santi020k/edge-testing` for Node.js tests. Keep this import out of your Worker.

## Usage

```ts
import { createFetchMock, createMockD1Database, createTestClock } from "@santi020k/edge-testing";

const db = createMockD1Database();
await db.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
await db.prepare("INSERT INTO notes (id, body) VALUES (?, ?)").bind("n1", "hello").run();

const clock = createTestClock(Date.UTC(2026, 0, 1));
clock.advance(60_000);

const mock = createFetchMock((request) => Response.json({ ok: request.method === "POST" }));
await fetchSomething({ fetcher: mock.fetch });
console.log(mock.calls[0]?.url);

db.close();
```

Run your real migrations, then exercise a Worker route against providers that never touch the network:

```ts
import {
  applyD1Migrations,
  createFetchMock,
  createMockD1Database,
  mockTurnstileSiteverify,
  readD1Migrations,
} from "@santi020k/edge-testing";

const db = createMockD1Database();
await applyD1Migrations(db, await readD1Migrations("migrations"));

const turnstile = createFetchMock(mockTurnstileSiteverify({ hostname: "app.example.com" }));
const app = createApp({ fetcher: turnstile.fetch });
const response = await app.request("/contact", { method: "POST" }, { DB: db, TURNSTILE_SECRET: "test" });
assert.equal(response.status, 201);
assert.equal(turnstile.calls.length, 1);
```

`createFetchMock` rejects with the caller's abort reason. If the signal is already aborted or
the upload is interrupted, the handler never runs and `calls` stays unchanged. Once the handler
starts, cancellation keeps its call record and discards any late response. The handler may still
finish, so account for its side effects in your test.

## Recovery after a failed migration

With `createMockD1Database()`, `applyD1Migrations` wraps each file and its tracking row in a
SQLite savepoint. A failed file leaves earlier files intact. Fix the failed SQL and run the same
list again. Keep transaction control outside the SQL files. Custom database adapters passed to
`applyD1Migrations` continue to manage their own transactions.

## Local Miniflare databases

When a test uses Miniflare, run each complete SQL file with `applyMiniflareMigrations`. It batches the file
and its tracking row together. This preserves multiline statements and quoted semicolons, rolls back a failed
file, and lets a later run skip successful files. The helper accepts the local D1 binding from your test
runtime. Miniflare remains a development dependency of the test suite.

```ts
import { applyMiniflareMigrations, readD1Migrations } from "@santi020k/edge-testing";

const db = await runtime.getD1Database("DB");
const files = await readD1Migrations(new URL("../migrations/", import.meta.url));
const applied = await applyMiniflareMigrations(db, files);
assert.deepEqual(
  applied,
  files.map((file) => file.name),
);
assert.deepEqual(await applyMiniflareMigrations(db, files), []);
```

## Fidelity limits

These are fixtures, not emulators. Known differences from Cloudflare: D1 `meta` only reports `changes` and `last_row_id` (and only from `run()`); objects bound to SQL are JSON-stringified instead of rejected; `first(column)` returns `null` for a missing column instead of throwing; R2 `list` does not support `delimiter`; the fetch mock has no routing, so branch inside your handler. KV is strongly consistent here, unlike real KV, and has no write-rate limit. Durable Object state runs no alarms by itself and has no input or output gates; call `alarm()` from the test.
