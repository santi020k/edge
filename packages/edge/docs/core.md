# `@santi020k/edge/core`

Web-standard runtime primitives for Hono applications on Cloudflare Workers (also runs on Node.js 22.23.4+):

- **Web Crypto helpers:** `hmacSha256Hex`, `hmacSha256Base64Url`, `sha256Hex`, `timingSafeEqual`, `hashIdentifier`, `randomToken`, `base64UrlEncode`, `base64UrlDecode`.
- **Error envelopes:** `EdgeError`, `createErrorHandler`, and `createNotFoundHandler`.
- **Environment preflight:** `validateEnv` and `formatPreflightReport` (Zod 4 or a compatible `EnvSchema`), `parseEnvFile`, and the `edge-preflight` CLI for CI and deploy scripts.
- **Middleware:** `securityHeaders`, `strictCors`, `blockCrossOriginWrites` (CSRF), `requestIdMiddleware`.
- **Request bodies:** `readJsonBody` reads a size-capped JSON body and validates it with any [Standard Schema](https://standardschema.dev) (Zod 4, Valibot, ArkType), with the same 400/408/413/415 errors in every app. `readBodyBytes` reads raw bytes for webhook signatures.
- **Signed tokens:** `createSignedToken` and `verifySignedToken` for short-lived, purpose-bound tokens such as OAuth `state`, invitation links, or WebSocket room access.
- **Secret vault:** `createSecretVault` encrypts stored OAuth tokens and provider credentials at rest with AES-256-GCM, HKDF-SHA-256 key derivation, associated authenticated data (`aad`), and zero-downtime key rotation (`previousSecrets` + `reseal`).
- **Password hashing:** `hashPassword` and `verifyPassword` for Workers-compatible PBKDF2-SHA256 (`100_000` iterations, canonical base64url, constant-time verify).
- **Safe outbound HTTP:** `safeFetch` and `parseRetryAfterMs` enforce HTTPS, `redirect: "manual"`, timeouts, optional host allowlists, and bounded retries respecting `Retry-After`.
- **JWKS verification:** `createJwksCache` and `verifyJwksJwt` verify RS256 and ES256 JWTs against remote JWKS with `Cache-Control` freshness and unknown-`kid` refresh cooldowns.
- **Idempotent writes:** `idempotencyKeys` runs a request with an `Idempotency-Key` header once and replays its stored response to every retry, backed by D1.
- **Scheduled jobs:** `createScheduledHandler` sends each cron trigger to named jobs, and `acquireLease` and `withLease` keep a job from overlapping with itself through D1.
- **Health checks:** `createHealthRoute` with pluggable dependency probes, and `createD1SchemaProbe` to check that the deployed code and its D1 schema agree.
- **Structured logging:** `createLogger` with key-based redaction, and `requestLogger` for one record per request.
- **Sortable IDs:** `createSortableId` and `parseSortableId` for prefixed, time-ordered, ULID-compatible primary keys.

## Install

Run `npm install @santi020k/edge hono@4` in your Worker project.
Install `zod@4` for the Zod examples below.

## Usage

```ts
import {
  createD1SchemaProbe,
  createErrorHandler,
  createHealthRoute,
  createLogger,
  createNotFoundHandler,
  blockCrossOriginWrites,
  createSortableId,
  EdgeError,
  readJsonBody,
  requestIdMiddleware,
  requestLogger,
  securityHeaders,
  strictCors,
} from "@santi020k/edge/core";
import { Hono } from "hono";
import { z } from "zod";

import type { envSchema } from "./env";

type Env = z.infer<typeof envSchema> & { DB: D1Database };

const logger = createLogger({ service: "api" });
const app = new Hono<{ Bindings: Env }>();

app.use("*", requestLogger({ logger, skip: (context) => context.req.path === "/health" }));
app.use("*", requestIdMiddleware());
app.use("*", securityHeaders({ contentSecurityPolicy: "default-src 'none'" }));
app.use("*", strictCors({ allowedOrigins: ["https://app.example.com"], credentials: true }));
app.use("*", blockCrossOriginWrites({ allowedOrigins: ["https://app.example.com"] }));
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

const NewThing = z.object({ name: z.string().trim().min(1).max(120) });

app.post("/things", async (context) => {
  const { name } = await readJsonBody(context.req.raw, { maxBytes: 16_384, schema: NewThing, timeoutMs: 5_000 });
  if (name.toLowerCase() === "admin") {
    throw new EdgeError("That name is reserved", { code: "name_reserved", details: { field: "name" }, status: 409 });
  }
  return context.json({ id: createSortableId({ prefix: "thg" }), name }, 201);
});
```

### Deploy preflight

The `EnvSchema<Output>` type from `@santi020k/edge/core` describes the synchronous `safeParse(input)` method that
`validateEnv` and the CLI call. It returns `{ success: true, data }` with the parsed output or
`{ success: false, error: { issues } }` with a path and a safe message for each issue. Zod 4 implements this
interface directly. If your project already wraps its configuration parser, it can implement the same contract
without installing Zod. Keep secret values out of issue paths and messages.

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
  - RESEND_API_KEY: Missing value
  - SESSION_SECRET: Value below the minimum
```

Use the exit status, `ok` and `issues[].key` for automation. The CLI and `validateEnv` report
fixed reasons such as `Missing value` or `Invalid format`. Custom validation messages can contain
credentials from other fields, so they stay out of reports. Keep schema paths and service names
static and free of private values.

It exits `0` when valid, `1` when invalid, and `2` on a usage or loading error, and `--json` prints `{ ok, service, issues }`. A `.ts` schema module loads through Node's built-in type stripping (Node 22.18+), so it must use erasable syntax only; otherwise point `--schema` at built JavaScript. Env files are read in order, and `process.env` overrides them unless you pass `--ignore-process-env`. Unknown keys are ignored as long as the schema is not `.strict()`. Inside a Worker, call `validateEnv(envSchema, env)` and `formatPreflightReport("api", result)` directly.

### Signed tokens

Sign short-lived claims without storing them, and bind each token to one purpose so it cannot pass for another kind:

```ts
import { createSignedToken, EdgeError, verifySignedToken } from "@santi020k/edge/core";

const state = await createSignedToken({
  claims: { returnTo: "/settings" },
  purpose: "oauth-state",
  secret: env.STATE_SIGNING_SECRET,
  ttlSeconds: 600,
});

// In the OAuth callback:
const result = await verifySignedToken({ purpose: "oauth-state", secret: env.STATE_SIGNING_SECRET, token: state });
if (!result.valid) {
  throw new EdgeError("This sign-in link is no longer valid", { code: `state_${result.reason}`, status: 400 });
}
const returnTo = String(result.claims.returnTo);
```

### Secret vault

Encrypt third-party OAuth tokens or provider credentials before storing them in D1, bound to the owning tenant or row:

```ts
import { createSecretVault } from "@santi020k/edge/core";

const vault = createSecretVault({
  previousSecrets: env.VAULT_KEY_PREVIOUS ? [env.VAULT_KEY_PREVIOUS] : [],
  secret: env.VAULT_KEY,
});

const sealed = await vault.seal(oauthAccessToken, { aad: `workspace:${workspaceId}` });

// On read, reseal lazily upgrades rows encrypted under an older key:
const { plaintext, resealed, rotated } = await vault.reseal(sealed, { aad: `workspace:${workspaceId}` });
if (rotated && resealed) {
  await env.DB.prepare("UPDATE accounts SET token = ? WHERE id = ?").bind(resealed, accountId).run();
}
```

### Safe outbound HTTP

Wrap third-party API calls with `safeFetch` so credentials never follow redirects to another host and stalled upstream
connections always time out:

```ts
import { safeFetch } from "@santi020k/edge/core";

const response = await safeFetch("https://graph.facebook.com/v25.0/me", {
  allowedHosts: ["graph.facebook.com"],
  headers: { Authorization: `Bearer ${token}` },
  retries: 2,
  timeoutMs: 10_000,
  totalTimeoutMs: 15_000,
});
```

A `ReadableStream` upload is single use. Send it with zero retries. The same call works in
Workers and in Node. The retry parser accepts integer seconds and HTTP dates. A malformed
`Retry-After` header leaves the configured backoff in effect.

`timeoutMs` applies to each attempt. The optional `totalTimeoutMs` covers all attempts and waits
through receipt of the final response headers. Expiry rejects the call with `upstream_timeout` (504).
After headers arrive, the caller owns the response body and must handle stream errors.
Pass the incoming request's `signal` to cancel outstanding work, including a pending retry.
Cancellation preserves the original reason. Use whole milliseconds from 1 to 2,147,483,647.

Read an incoming body once. `readBodyBytes` and `readJsonBody` report `invalid_body` (400) for
an already consumed or locked stream. An oversized body still fails with `body_too_large` (413)
even if another reader holds a clone.

Both readers honor `request.signal`. Cancellation before reading leaves the stream untouched.
Cancellation during a read stops the reader and rejects with the caller's reason.
Set `timeoutMs` to a whole number between 1 and 2,147,483,647 to limit the entire upload read.
The timer starts once and expires with `body_timeout` (408) even when chunks keep arriving.
It excludes JSON parsing and schema validation. Omitting it leaves the read without a timer.

### Idempotent writes

Mobile clients and payment flows retry writes when a connection drops. With `idempotencyKeys`, the first request with
an `Idempotency-Key` header runs, and every retry within the TTL gets the same response back instead of creating a
second order or charge:

```ts
import { idempotencyKeys } from "@santi020k/edge/core";

app.use(
  "/api/*",
  idempotencyKeys({
    db: (c) => c.env.DB,
    scope: (c) => c.get("userId"),
    ttlSeconds: 86_400,
  }),
);
```

Add `IDEMPOTENCY_MIGRATION_SQL` to a D1 migration first. It creates one `edge_idempotency_keys` table and is safe to
apply again.

### Scheduled jobs

Route every cron trigger through one handler. Each job logs its outcome and duration, a failed job does not stop the
others, and a lease keeps a slow job from overlapping with its next run:

```ts
import { createLogger, createScheduledHandler, withLease } from "@santi020k/edge/core";

const scheduled = createScheduledHandler<Env>({
  jobs: [
    { crons: ["*/15 * * * *"], name: "sync-reports", run: ({ env }) => syncReports(env) },
    {
      matches: ({ scheduledTime }) => scheduledTime.getUTCHours() === 5,
      name: "daily-charges",
      run: ({ env }) => withLease(env.DB, { name: "cron:daily-charges", ttlSeconds: 900 }, () => postDailyCharges(env)),
    },
  ],
  logger: createLogger({ service: "api" }),
});

export default { fetch: app.fetch, scheduled } satisfies ExportedHandler<Env>;
```

Add `LEASE_MIGRATION_SQL` to a D1 migration before the first lease. It creates one `edge_leases` table and is safe to
apply again.

## Behavior and limits

- **`idempotencyKeys`** covers `POST` and `PATCH` by default. Keys are 1-255 visible ASCII characters, stored per `scope`; without `scope` every client shares one key space, so set it whenever keys come from more than one client. A repeat with a different method, path, query, or body fails with 422 `idempotency_key_reused`, and one that arrives while the first is running fails with 409 `idempotency_request_in_progress` and `Retry-After: 1`. Replays carry `Idempotency-Replayed: true` and only the stored `Content-Type` and `Location` headers. Responses with status 500 or above, and thrown errors, release the key so the client can retry. Response bodies are stored byte for byte up to `maxResponseBytes` (64 KiB); a larger response, a `text/event-stream` response, and statuses that never carry a body (204, 205, 304) replay their status and headers without a body. A request that outlives its TTL never overwrites or releases the claim of a newer request with the same key. Request bodies over `maxRequestBytes` (64 KiB) fail with 413.
- **`timingSafeEqual`** runs in time proportional to the longer input and independent of where the first difference is. Inputs of different lengths always compare unequal; the length itself is not hidden. Strings compare by UTF-8 bytes.
- **`base64UrlDecode`** is strict: it rejects `+`, `/`, whitespace, and impossible lengths.
- **`createErrorHandler`** always sets `Cache-Control: no-store` and an `X-Request-Id`, and never includes stack traces. `EdgeError` messages and `details` are exposed only when `expose` is true (default: status below 500). Any other error becomes a generic `500 internal_error`. Hono `HTTPException` client errors (for example from `bodyLimit` or `basicAuth`) keep their 4xx status and response headers. `onError` is called for 5xx errors only, and an exception thrown inside it is swallowed.
- **`validateEnv` / `formatPreflightReport`** report variable names and Zod messages only. As a safeguard, if a message contains the offending string value (4+ characters), that value is replaced with `[REDACTED]`. Avoid custom messages that embed other secrets.
- **`createLogger`** redacts values whose **key** matches `secret`, `token`, `password`, `passwd`, `authorization`, `cookie`, `credential`, `session`, `jwt`, `api_key`, `access_key`, `private_key`, or `signature` (case-insensitive), plus any `redactKeys`. It walks nested objects and arrays up to depth 4. It does **not** inspect string values, so a token embedded in a free-form message is logged as-is. `Error` instances serialize as `{}`; log the fields you need explicitly.
- **`strictCors`** allows exact origins only (case-insensitive) and reflects the caller origin instead of emitting `*`. Configuring `"*"` together with `credentials: true` throws at startup. `Vary: Origin` is appended to every response. It answers every `OPTIONS` request itself: `204` for allowed origins, `403` otherwise.
- **`blockCrossOriginWrites`** lets `GET`, `HEAD`, and `OPTIONS` through. Every other method needs an `Origin` that is the API's own or in `allowedOrigins` (exact, case-insensitive), or it fails with `403 cross_origin_request`. A write without `Origin` fails with `403 origin_required` unless `allowMissingOrigin` is on, and fails with `cross_origin_request` whenever `Sec-Fetch-Site` says it came from another site. A write with a body, or with a `Content-Type`, must declare `application/json` (or one of `contentTypes`), or it fails with `415 unsupported_media_type`. `"*"` and `"null"` origins throw at startup. Register `createErrorHandler` so these become JSON envelopes.
- **`readJsonBody`** requires a JSON `Content-Type` (`415 unsupported_media_type`), refuses bodies over `maxBytes` (default 64 KiB) from `Content-Length` or while streaming (`413 body_too_large`, with `details.maxBytes`), and fails with `400 empty_body`, `invalid_body`, `invalid_json` (including invalid UTF-8), or `invalid_request`. Schema failures list up to 20 `{ path, message }` pairs in `details.issues`, such as `{ path: "items.0.name" }`. It consumes the request stream, so do not also call `context.req.json()`. **`readBodyBytes`** applies the same limit and returns the raw bytes, which webhook signatures need. Set `requireBody: true` to reject requests that have no body stream with `400 missing_body`. An empty stream still returns zero bytes and the JSON reader reports `400 empty_body`.
- **`createSignedToken` / `verifySignedToken`** sign `<payload>.<signature>` (both base64url) with HMAC-SHA256 over `purpose:payload`, and add an `exp` claim in Unix seconds, which callers may not set. Claims are signed, not encrypted. Verification compares signatures in constant time, never throws for a bad token, and resolves `{ valid: false, reason }` with `malformed`, `invalid` (wrong secret or purpose, or edited claims), or `expired` (at `exp` exactly). Tokens over 8 KiB are `malformed`. Purposes are 1-64 characters from letters, digits, and `. _ : -`.
- **`createSecretVault`** requires secrets of at least 32 UTF-8 (or raw) bytes and derives AES-256-GCM keys via HKDF-SHA-256 (`santi020k/edge-vault/v1`). Each `seal` generates a fresh 96-bit random IV and outputs `v1.<iv>.<ciphertext>`. Passing `aad` binds the ciphertext to a tenant or row so moved values fail decryption (`500 vault_decrypt_failed`, unexposed). `previousSecrets` are tried in order on `unseal` and `reseal`.
- **`hashPassword` / `verifyPassword`** use `pbkdf2-sha256$<iterations>$<16-byte-salt>$<32-byte-digest>` with canonical unpadded base64url and default `100_000` iterations (`PASSWORD_HASH_ITERATIONS`, Cloudflare Workers' Web Crypto ceiling). `verifyPassword` rejects malformed hashes, non-canonical base64url, passwords over 1024 UTF-8 bytes, and iteration counts outside `[minIterations, maxIterations]` by returning `false`.
- **`safeFetch`** always passes `redirect: "manual"` (Workers rejects `redirect: "error"`) and refuses 3xx responses (`502 upstream_redirect_blocked`) unless `allowRedirects: true`. It requires `https:` unless `allowHttp: true`, rejects URL credentials, supports exact and `*.domain` host allowlists, composes `AbortSignal.timeout` with any caller `signal`, and cancels unread bodies before retrying (`429`, `502`, `503`, `504` by default) while respecting `Retry-After`. It retries only idempotent methods unless `retryNonIdempotent: true`, so a `POST` that timed out is never sent twice by accident, and refuses `retries` with a `ReadableStream` body, which cannot be sent again.
- **`createJwksCache` / `verifyJwksJwt`** verify RS256 and ES256 JWTs with Web Crypto. Cache entries expire at the shorter of `ttlSeconds` and the JWKS response's `Cache-Control: max-age` minus `Age`, share one concurrent fetch, and rate-limit unknown-`kid` refetches by `refreshCooldownSeconds`. Failed fetches throw `503 jwks_certs_unavailable` and are never cached.
- **`createScheduledHandler`** runs every job whose `crons` lists the trigger or whose `matches` accepts it, in order. It logs `scheduled_job_completed` or `scheduled_job_failed` with `job`, `cron`, `durationMs`, and for failures `errorName` and `errorMessage`, so keep secrets out of error messages. If any job fails, it rejects with an `AggregateError` after the others finish, so Cloudflare records the run as failed. A trigger that matches no job rejects and logs `scheduled_no_job`. Job names must be unique, and each job needs `crons` or `matches`.
- **`acquireLease`** claims a free or lapsed lease with one `INSERT … ON CONFLICT … DO UPDATE … WHERE` statement, so two Workers never both get it, and resolves `null` while it is held. `expiresAt` is in Unix milliseconds. `renew` and `release` only act while the caller still holds the lease and resolve `false` once someone else may hold it. **`withLease`** releases the lease even when the task throws, ignores a failed release (the lease lapses after `ttlSeconds`), and resolves `{ acquired: false }` without running the task while the lease is held.
- **`securityHeaders`** sets `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, optional `Content-Security-Policy`, and `Strict-Transport-Security` (HTTPS requests only).
- **`createHealthRoute`** responds with `Cache-Control: no-store`, `200` when every probe is healthy and `503` otherwise. A probe that throws is reported as `probe_failed`.
- **`requestLogger`** logs one `request` record per request with `method`, `path`, `status`, `durationMs`, and, when present, `requestId`, `cfRay`, and `colo`. The query string, headers, and bodies are never logged. Status 500 and above logs at `error`, 400 and above at `warn`. Register it before `requestIdMiddleware` so the record carries the request ID.
- **`createD1SchemaProbe`** checks `sqlite_master` for the listed tables and, with `migration`, that Wrangler recorded that file in `d1_migrations` (`migrationsTable` to override). Its failure detail names missing tables and the migration only. Table names are validated when the probe is created.
- **`createSortableId`** returns 26 characters of lowercase Crockford base32: a 48-bit millisecond timestamp, then 80 random bits from `crypto.getRandomValues`. IDs sort by creation time to the millisecond; IDs from the same millisecond sort randomly. The timestamp is readable, so never use one as a secret or an unguessable token: use `randomToken` for those. `parseSortableId` returns `null` for anything that is not a well-formed ID.
- **`parseEnvFile`** accepts `KEY=value`, `export KEY=value`, `#` comments, and single- or double-quoted values on one line. Parse errors name the line number only, never its contents.
