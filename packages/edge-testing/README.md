# `@santi020k/edge-testing`

Zero-dependency Node.js 22+ test fixtures for Cloudflare Workers and Hono code. This is the only `@santi020k/edge-*` package that imports Node built-ins (`node:sqlite`); use it in tests, never in Worker code.

- `createMockD1Database()`: Real in-memory SQLite database (`node:sqlite`) behind a D1-shaped API: `prepare`, `bind`, `first`, `all`, `run`, `batch` (wrapped in a transaction), and `exec`. Call `close()` when done.
- `createMockR2Bucket()`: In-memory bucket with `put`, `get`, `head`, `delete`, `list` (prefix, limit, cursor; binary key order), HTTP/custom metadata, SHA-256-derived ETags, and `setUploadedAt` for age-based tests.
- `createFetchMock(handler)`: A `fetch` replacement that records every request (`method`, `url`, lowercase `headers`, text `body`) in `calls` and answers with your single handler function.
- `createTestClock()`: Deterministic clock (`now`, `date`, `advance`, `set`) for rate-limit windows, replay checks, and token expiry.

## Install

```sh
pnpm add -D @santi020k/edge-testing
```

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

## Fidelity limits

These are fixtures, not emulators. Known differences from Cloudflare: D1 `meta` only reports `changes` and `last_row_id` (and only from `run()`); objects bound to SQL are JSON-stringified instead of rejected; `first(column)` returns `null` for a missing column instead of throwing; R2 `list` does not support `delimiter`; the fetch mock has no routing, so branch inside your handler.
