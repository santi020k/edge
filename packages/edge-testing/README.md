# `@santi020k/edge-testing`

Zero-dependency test fixtures for Cloudflare Workers and Hono applications:

- `createMockD1Database()`: Real in-memory SQLite database via Node.js 22 `node:sqlite`, exposing a Cloudflare D1-compatible API (`prepare`, `bind`, `first`, `all`, `run`, `batch`, `exec`).
- `createMockR2Bucket()`: In-memory R2 bucket with `put`, `get`, `head`, `delete`, `list`, metadata, and ETags.
- `createFetchMock()`: Strict request recorder and route responder for external APIs.
- `createTestClock()`: Deterministic clock for rate-limit windows, replay checks, and token expiration.

## Install

```sh
pnpm add -D @santi020k/edge-testing
```
