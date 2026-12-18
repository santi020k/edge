# `@santi020k/edge-core`

Web-standard runtime primitives for Hono applications on Cloudflare Workers (also runs on Node.js 22+):

- **Web Crypto helpers:** `hmacSha256Hex`, `hmacSha256Base64Url`, `sha256Hex`, `timingSafeEqual`, `hashIdentifier`, `randomToken`, `base64UrlEncode`, `base64UrlDecode`.
- **Error envelopes:** `EdgeError`, `createErrorHandler`, and `createNotFoundHandler`.
- **Environment preflight:** `validateEnv` and `formatPreflightReport` (Zod 4).
- **Middleware:** `securityHeaders`, `strictCors`, `requestIdMiddleware`.
- **Health checks:** `createHealthRoute` with pluggable dependency probes.
- **Structured logging:** `createLogger` with key-based redaction.

## Install

```sh
pnpm add @santi020k/edge-core hono zod
```

## Usage

```ts
import {
  createErrorHandler,
  createHealthRoute,
  createLogger,
  createNotFoundHandler,
  EdgeError,
  formatPreflightReport,
  requestIdMiddleware,
  securityHeaders,
  strictCors,
  validateEnv,
} from "@santi020k/edge-core";
import { Hono } from "hono";
import { z } from "zod";

const EnvSchema = z.object({ APP_ORIGIN: z.url(), SESSION_SECRET: z.string().min(32) });

const logger = createLogger({ service: "api" });
const app = new Hono<{ Bindings: z.infer<typeof EnvSchema> }>();

app.use("*", requestIdMiddleware());
app.use("*", securityHeaders({ contentSecurityPolicy: "default-src 'none'" }));
app.use("*", strictCors({ allowedOrigins: ["https://app.example.com"], credentials: true }));
app.onError(
  createErrorHandler({
    onError: (_error, context, requestId) => logger.error("unhandled", { path: context.req.path, requestId }),
  }),
);
app.notFound(createNotFoundHandler());

app.get("/health", createHealthRoute({ service: "api", version: "0.1.0" }));
app.post("/things", () => {
  throw new EdgeError("Name is required", { code: "invalid_payload", details: { field: "name" }, status: 422 });
});

// At deploy time or in a preflight script:
const preflight = validateEnv(EnvSchema, process.env);
if (!preflight.ok) {
  throw new Error(formatPreflightReport("api", preflight));
}
```

## Behavior and limits

- **`timingSafeEqual`** runs in time proportional to the longer input and independent of where the first difference is. Inputs of different lengths always compare unequal; the length itself is not hidden. Strings compare by UTF-8 bytes.
- **`base64UrlDecode`** is strict: it rejects `+`, `/`, whitespace, and impossible lengths.
- **`createErrorHandler`** always sets `Cache-Control: no-store` and an `X-Request-Id`, and never includes stack traces. `EdgeError` messages and `details` are exposed only when `expose` is true (default: status below 500). Any other error becomes a generic `500 internal_error`. Hono `HTTPException` client errors (for example from `bodyLimit` or `basicAuth`) keep their 4xx status and response headers. `onError` is called for 5xx errors only, and an exception thrown inside it is swallowed.
- **`validateEnv` / `formatPreflightReport`** report variable names and Zod messages only. As a safeguard, if a message contains the offending string value (4+ characters), that value is replaced with `[REDACTED]`. Avoid custom messages that embed other secrets.
- **`createLogger`** redacts values whose **key** matches `secret`, `token`, `password`, `passwd`, `authorization`, `cookie`, `credential`, `session`, `jwt`, `api_key`, `access_key`, `private_key`, or `signature` (case-insensitive), plus any `redactKeys`. It walks nested objects and arrays up to depth 4. It does **not** inspect string values, so a token embedded in a free-form message is logged as-is. `Error` instances serialize as `{}`; log the fields you need explicitly.
- **`strictCors`** allows exact origins only (case-insensitive) and reflects the caller origin instead of emitting `*`. Configuring `"*"` together with `credentials: true` throws at startup. `Vary: Origin` is appended to every response. It answers every `OPTIONS` request itself: `204` for allowed origins, `403` otherwise.
- **`securityHeaders`** sets `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, optional `Content-Security-Policy`, and `Strict-Transport-Security` (HTTPS requests only).
- **`createHealthRoute`** responds with `Cache-Control: no-store`, `200` when every probe is healthy and `503` otherwise. A probe that throws is reported as `probe_failed`.
