# `@santi020k/edge-core`

Web-standard runtime primitives for Hono applications on Cloudflare Workers (also runs on Node.js 22+):

- **Web Crypto helpers:** `hmacSha256Hex`, `hmacSha256Base64Url`, `sha256Hex`, `timingSafeEqual`, `hashIdentifier`, `randomToken`, `base64UrlEncode`, `base64UrlDecode`.
- **Error envelopes:** `EdgeError`, `createErrorHandler`, and `createNotFoundHandler`.
- **Environment preflight:** `validateEnv` and `formatPreflightReport` (Zod 4), `parseEnvFile`, and the `edge-preflight` CLI for CI and deploy scripts.
- **Middleware:** `securityHeaders`, `strictCors`, `requestIdMiddleware`.
- **Health checks:** `createHealthRoute` with pluggable dependency probes, and `createD1SchemaProbe` to check that the deployed code and its D1 schema agree.
- **Structured logging:** `createLogger` with key-based redaction, and `requestLogger` for one record per request.
- **Sortable IDs:** `createSortableId` and `parseSortableId` for prefixed, time-ordered, ULID-compatible primary keys.

## Install

```sh
pnpm add @santi020k/edge-core hono zod
```

## Usage

```ts
import {
  createD1SchemaProbe,
  createErrorHandler,
  createHealthRoute,
  createLogger,
  createNotFoundHandler,
  createSortableId,
  EdgeError,
  requestIdMiddleware,
  requestLogger,
  securityHeaders,
  strictCors,
} from "@santi020k/edge-core";
import { Hono } from "hono";
import type { z } from "zod";

import type { envSchema } from "./env";

type Env = z.infer<typeof envSchema> & { DB: D1Database };

const logger = createLogger({ service: "api" });
const app = new Hono<{ Bindings: Env }>();

app.use("*", requestLogger({ logger, skip: (context) => context.req.path === "/health" }));
app.use("*", requestIdMiddleware());
app.use("*", securityHeaders({ contentSecurityPolicy: "default-src 'none'" }));
app.use("*", strictCors({ allowedOrigins: ["https://app.example.com"], credentials: true }));
app.onError(
  createErrorHandler({
    onError: (_error, context, requestId) => logger.error("unhandled", { path: context.req.path, requestId }),
  }),
);
app.notFound(createNotFoundHandler());

app.get(
  "/health",
  createHealthRoute({
    checks: {
      database: createD1SchemaProbe({
        database: (context) => context.env.DB,
        migration: "0004_add_invoices.sql",
        tables: ["accounts", "invoices"],
      }),
    },
    revision: "2026-12-18.1",
    service: "api",
    version: "1.4.2",
  }),
);
app.post("/things", async (context) => {
  const body = await context.req.json<{ name?: string }>();
  if (!body.name) {
    throw new EdgeError("Name is required", { code: "invalid_payload", details: { field: "name" }, status: 422 });
  }
  return context.json({ id: createSortableId({ prefix: "thg" }), name: body.name }, 201);
});
```

### Deploy preflight

Keep the environment schema in its own module, so the Worker and the CLI share it:

```ts
// src/env.ts
import { z } from "zod";

export const envSchema = z.object({
  APP_ORIGIN: z.url(),
  RESEND_API_KEY: z.string().startsWith("re_"),
  SESSION_SECRET: z.string().min(32),
});
```

Then check it in CI or before `wrangler deploy`. The report lists variable names and reasons, never values:

```sh
pnpm exec edge-preflight --schema src/env.ts --service api              # process.env, such as CI secrets
pnpm exec edge-preflight --schema src/env.ts --env-file .dev.vars --ignore-process-env  # local Wrangler secrets
```

```text
[preflight] api: 2 invalid or missing environment variable(s)
  - RESEND_API_KEY: Invalid input: expected string, received undefined
  - SESSION_SECRET: Too small: expected string to have >=32 characters
```

It exits `0` when valid, `1` when invalid, and `2` on a usage or loading error, and `--json` prints `{ ok, service, issues }`. A `.ts` schema module loads through Node's built-in type stripping (Node 22.18+), so it must use erasable syntax only; otherwise point `--schema` at built JavaScript. Env files are read in order, and `process.env` overrides them unless you pass `--ignore-process-env`. Unknown keys are ignored as long as the schema is not `.strict()`. Inside a Worker, call `validateEnv(envSchema, env)` and `formatPreflightReport("api", result)` directly.

## Behavior and limits

- **`timingSafeEqual`** runs in time proportional to the longer input and independent of where the first difference is. Inputs of different lengths always compare unequal; the length itself is not hidden. Strings compare by UTF-8 bytes.
- **`base64UrlDecode`** is strict: it rejects `+`, `/`, whitespace, and impossible lengths.
- **`createErrorHandler`** always sets `Cache-Control: no-store` and an `X-Request-Id`, and never includes stack traces. `EdgeError` messages and `details` are exposed only when `expose` is true (default: status below 500). Any other error becomes a generic `500 internal_error`. Hono `HTTPException` client errors (for example from `bodyLimit` or `basicAuth`) keep their 4xx status and response headers. `onError` is called for 5xx errors only, and an exception thrown inside it is swallowed.
- **`validateEnv` / `formatPreflightReport`** report variable names and Zod messages only. As a safeguard, if a message contains the offending string value (4+ characters), that value is replaced with `[REDACTED]`. Avoid custom messages that embed other secrets.
- **`createLogger`** redacts values whose **key** matches `secret`, `token`, `password`, `passwd`, `authorization`, `cookie`, `credential`, `session`, `jwt`, `api_key`, `access_key`, `private_key`, or `signature` (case-insensitive), plus any `redactKeys`. It walks nested objects and arrays up to depth 4. It does **not** inspect string values, so a token embedded in a free-form message is logged as-is. `Error` instances serialize as `{}`; log the fields you need explicitly.
- **`strictCors`** allows exact origins only (case-insensitive) and reflects the caller origin instead of emitting `*`. Configuring `"*"` together with `credentials: true` throws at startup. `Vary: Origin` is appended to every response. It answers every `OPTIONS` request itself: `204` for allowed origins, `403` otherwise.
- **`securityHeaders`** sets `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, optional `Content-Security-Policy`, and `Strict-Transport-Security` (HTTPS requests only).
- **`createHealthRoute`** responds with `Cache-Control: no-store`, `200` when every probe is healthy and `503` otherwise. A probe that throws is reported as `probe_failed`.
- **`requestLogger`** logs one `request` record per request with `method`, `path`, `status`, `durationMs`, and, when present, `requestId`, `cfRay`, and `colo`. The query string, headers, and bodies are never logged. Status 500 and above logs at `error`, 400 and above at `warn`. Register it before `requestIdMiddleware` so the record carries the request ID.
- **`createD1SchemaProbe`** checks `sqlite_master` for the listed tables and, with `migration`, that Wrangler recorded that file in `d1_migrations` (`migrationsTable` to override). Its failure detail names missing tables and the migration only. Table names are validated when the probe is created.
- **`createSortableId`** returns 26 characters of lowercase Crockford base32: a 48-bit millisecond timestamp, then 80 random bits from `crypto.getRandomValues`. IDs sort by creation time to the millisecond; IDs from the same millisecond sort randomly. The timestamp is readable, so never use one as a secret or an unguessable token: use `randomToken` for those. `parseSortableId` returns `null` for anything that is not a well-formed ID.
- **`parseEnvFile`** accepts `KEY=value`, `export KEY=value`, `#` comments, and single- or double-quoted values on one line. Parse errors name the line number only, never its contents.
