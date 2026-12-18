# `@santi020k/edge-guard`

Abuse protection and access boundary middleware for Cloudflare Workers and Hono:

- **HMAC-hashed rate limiting:** `createRateLimitMiddleware`, `createD1RateLimitStore`, `createMemoryRateLimitStore`, `pruneExpiredRateLimits`, `extractClientIp`, and `RATE_LIMIT_MIGRATION_SQL`. Client identifiers are hashed with your HMAC secret before storage; raw IP addresses are never persisted.
- **Turnstile verification:** `verifyTurnstileToken` and `createTurnstileMiddleware` with optional hostname and action pinning.
- **Cloudflare Access:** `verifyCloudflareAccessJwt`, `createCloudflareAccessMiddleware`, and `createAccessJwksCache` using Web Crypto RS256 verification against your team JWKS.

## Install

```sh
pnpm add @santi020k/edge-guard @santi020k/edge-core hono
```

## Usage

```ts
import { createErrorHandler } from "@santi020k/edge-core";
import {
  createCloudflareAccessMiddleware,
  createD1RateLimitStore,
  createRateLimitMiddleware,
  createTurnstileMiddleware,
} from "@santi020k/edge-guard";
import { Hono } from "hono";

type Bindings = { DB: D1Database; RATE_LIMIT_SECRET: string; TURNSTILE_SECRET: string };
const app = new Hono<{ Bindings: Bindings }>();
app.onError(createErrorHandler());

// Apply RATE_LIMIT_MIGRATION_SQL to D1 once (wrangler d1 migrations).
app.use("/contact", (context, next) =>
  createRateLimitMiddleware({
    hmacSecret: context.env.RATE_LIMIT_SECRET,
    limit: 5,
    scope: "contact",
    store: createD1RateLimitStore(context.env.DB),
    windowSeconds: 60,
  })(context, next),
);
app.use("/contact", (context, next) =>
  createTurnstileMiddleware({ expectedHostname: "app.example.com", secretKey: context.env.TURNSTILE_SECRET })(
    context,
    next,
  ),
);
app.post("/contact", (context) => context.json({ ok: true }));

app.use(
  "/admin/*",
  createCloudflareAccessMiddleware({ audience: "<access-aud-tag>", teamDomain: "team.cloudflareaccess.com" }),
);
```

## Behavior and limits

### Rate limiting

- Fixed windows of `windowSeconds`, aligned to the Unix epoch. A client can send up to `2 × limit` requests across a window boundary.
- The D1 store increments with a single `INSERT … ON CONFLICT DO UPDATE … RETURNING` statement, which is atomic in D1/SQLite.
- Expired rows are not deleted on the request path. Call `pruneExpiredRateLimits(env.DB)` from a Cron Trigger: it removes up to `batchSize` (default 1000) expired buckets per run, oldest first, and returns the count, so a result equal to `batchSize` means more remain.
- `createMemoryRateLimitStore` is per-isolate and intended for tests and local development only.
- `extractClientIp` trusts only `CF-Connecting-IP`. `X-Forwarded-For` is ignored because clients control it. Requests without the header share one `"anonymous"` bucket. Behind another proxy, pass `resolveClientKey`.
- Responses include `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` (seconds). Denied requests throw `EdgeError` `429 rate_limited` with `Retry-After`.

### Turnstile

- `verifyTurnstileToken` never throws for remote failures. Network errors, non-2xx responses, unparsable bodies, and any `success` value other than `true` return `ok: false`. Tokens longer than 2048 characters are rejected without a network call.
- `expectedHostname` / `expectedAction` reject a successful token issued for another hostname or action (including a missing one).
- The middleware reads the token from the `CF-Turnstile-Response` header by default (override with `extractToken`), forwards `CF-Connecting-IP` as `remoteip` when present, and throws `400 turnstile_missing` or `403 turnstile_failed`.
- Turnstile tokens are single-use on Cloudflare's side; this package does not add its own replay cache.

### Cloudflare Access

- Verifies the `Cf-Access-Jwt-Assertion` header: RS256 only, `kid` must match an RSA key from `https://<team>/cdn-cgi/access/certs`, then checks `iss` equals `https://<team>`, `aud` contains `audience`, `exp` is in the future, and `nbf` (when present) is not in the future. No clock-skew leeway is applied.
- Malformed tokens return `401`; certificate fetch failures return `503`. Verified claims are stored on the context as `cloudflareAccessClaims`.
- `createCloudflareAccessMiddleware` caches the team JWKS per isolate by default: keys are reused for 5 minutes (`ttlSeconds`), a token with an unknown `kid` triggers at most one refetch every 30 seconds (`refreshCooldownSeconds`) so rotated keys are picked up without letting forged `kid` values hammer the certs endpoint, concurrent misses share one request, and failed fetches are never cached. Pass your own `createAccessJwksCache({ ... })` as `jwksCache` to tune or share it. `verifyCloudflareAccessJwt` only caches when you pass `jwksCache`; otherwise every call fetches the JWKS.
