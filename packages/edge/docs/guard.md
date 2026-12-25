# `@santi020k/edge/guard`

Abuse protection and access boundary middleware for Cloudflare Workers and Hono:

- **HMAC-hashed rate limiting:** `createRateLimitMiddleware` with a D1 (`createD1RateLimitStore`), KV (`createKvRateLimitStore`), Durable Object (`createDurableObjectRateLimitStore` and `RateLimitDurableObject`), or in-memory store, plus `createRateLimitBindingMiddleware` for Cloudflare's Rate Limiting binding, `pruneExpiredRateLimits`, `extractClientIp`, and `RATE_LIMIT_MIGRATION_SQL`. Client identifiers are hashed with your HMAC secret before storage; raw IP addresses are never persisted.
- **Turnstile verification:** `verifyTurnstileToken` and `createTurnstileMiddleware` with optional hostname and action pinning.
- **Cloudflare Access:** `verifyCloudflareAccessJwt`, `createCloudflareAccessMiddleware`, and `createAccessJwksCache` using Web Crypto RS256 verification against your team JWKS.
- **HMAC & Meta webhooks:** `verifyHmacSha256Signature`, `verifyMetaWebhook`, and `verifyMetaWebhookChallenge` for constant-time `X-Hub-Signature-256` verification and Meta/WhatsApp/Instagram webhook subscription handshakes.

## Install

Run `npm install @santi020k/edge hono@4` in your Worker project.

## Usage

```ts
import { createErrorHandler } from "@santi020k/edge/core";
import {
  createCloudflareAccessMiddleware,
  createD1RateLimitStore,
  createRateLimitMiddleware,
  createTurnstileMiddleware,
} from "@santi020k/edge/guard";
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

### Choosing a rate-limit store

| Store                               | Consistency                          | Good for                                      | Setup                                                                             |
| ----------------------------------- | ------------------------------------ | --------------------------------------------- | --------------------------------------------------------------------------------- |
| `createD1RateLimitStore`            | Exact (one atomic statement)         | Most limits: sign-in, contact forms, API keys | `RATE_LIMIT_MIGRATION_SQL` and a Cron Trigger that calls `pruneExpiredRateLimits` |
| `createDurableObjectRateLimitStore` | Exact, ordered per key               | Hot keys and traffic that arrives in bursts   | Export `RateLimitDurableObject` and bind it                                       |
| `createRateLimitBindingMiddleware`  | Approximate, per Cloudflare location | High-volume limits with no storage round trip | A `ratelimits` binding                                                            |
| `createKvRateLimitStore`            | Approximate (eventually consistent)  | Low-rate limits on long windows               | A KV namespace                                                                    |
| `createMemoryRateLimitStore`        | One isolate only                     | Tests and local development                   | None                                                                              |

The Durable Object store keeps one tiny object per hashed key and deletes it with an alarm when the window ends:

```ts
import { createDurableObjectRateLimitStore, createRateLimitMiddleware } from "@santi020k/edge/guard";

// Durable Object classes must be exported from the Worker entry.
export { RateLimitDurableObject } from "@santi020k/edge/guard";

app.use("/api/*", (context, next) =>
  createRateLimitMiddleware({
    hmacSecret: context.env.RATE_LIMIT_SECRET,
    limit: 120,
    scope: "api",
    store: createDurableObjectRateLimitStore(context.env.RATE_LIMITER),
    windowSeconds: 60,
  })(context, next),
);
```

```jsonc
// wrangler.jsonc
{
  "durable_objects": { "bindings": [{ "name": "RATE_LIMITER", "class_name": "RateLimitDurableObject" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["RateLimitDurableObject"] }]
}
```

Cloudflare's Rate Limiting binding sets the limit and its 10- or 60-second period in configuration:

```ts
import { createRateLimitBindingMiddleware } from "@santi020k/edge/guard";

app.use("/search", (context, next) =>
  createRateLimitBindingMiddleware({
    binding: context.env.SEARCH_LIMITER,
    hmacSecret: context.env.RATE_LIMIT_SECRET,
    scope: "search",
  })(context, next),
);
```

```jsonc
// wrangler.jsonc
{
  "ratelimits": [{ "name": "SEARCH_LIMITER", "namespace_id": "1001", "simple": { "limit": 30, "period": 60 } }]
}
```

### Meta, WhatsApp, and HMAC webhooks

Verify subscription handshakes and raw request bodies from Meta, WhatsApp, Instagram, or GitHub in constant time:

```ts
import { readBodyBytes } from "@santi020k/edge/core";
import { verifyMetaWebhook, verifyMetaWebhookChallenge } from "@santi020k/edge/guard";

app.get("/webhooks/whatsapp", (context) => {
  const { challenge } = verifyMetaWebhookChallenge({
    request: context.req.raw,
    verifyToken: context.env.WHATSAPP_VERIFY_TOKEN,
  });
  return context.text(challenge);
});

app.post("/webhooks/whatsapp", async (context) => {
  const rawBody = await readBodyBytes(context.req.raw, { maxBytes: 256_000 });
  await verifyMetaWebhook({
    appSecret: context.env.WHATSAPP_APP_SECRET,
    payload: rawBody,
    signatureHeader: context.req.header("X-Hub-Signature-256") ?? "",
  });
  return context.text("OK");
});
```

## Behavior and limits

### Rate limiting

- Fixed windows of `windowSeconds`, aligned to the Unix epoch. A client can send up to `2 × limit` requests across a window boundary.
- The D1 store increments with a single `INSERT … ON CONFLICT DO UPDATE … RETURNING` statement, which is atomic in D1/SQLite.
- Expired rows are not deleted on the request path. Call `pruneExpiredRateLimits(env.DB)` from a Cron Trigger: it removes up to `batchSize` (default 1000) expired buckets per run, oldest first, and returns the count, so a result equal to `batchSize` means more remain.
- `createMemoryRateLimitStore` is per-isolate and intended for tests and local development only.
- `createKvRateLimitStore` reads, increments, and writes one key per bucket (`edge-rl:<hash>:<bucket>`, with `prefix` to override) that expires with the window, never sooner than KV's 60-second minimum. KV is eventually consistent and allows about one write per second per key, so concurrent requests can share a count and a write can fail under bursts. Keep it for low-rate limits.
- `RateLimitDurableObject` validates every increment (a window of 1 second to 31 days) and answers 404 to anything but `POST /increment`. Durable Objects have no public URL, so only your Worker can reach it. Its alarm deletes the bucket once the window ends, so idle keys leave no storage behind.
- `createRateLimitBindingMiddleware` hashes the client key before calling `limit`, throws `429 rate_limited` with `Retry-After` (`retryAfterSeconds`, default 60) when the binding refuses, and sends no `RateLimit-*` headers because the binding does not report counts. Its counts are kept per Cloudflare location.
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

### HMAC and Meta webhooks

- `verifyHmacSha256Signature` and `verifyMetaWebhook` compare the 64-character hex HMAC-SHA256 digest over exact raw bytes (`Uint8Array` or `string`) in constant time, throwing `401 webhook_signature_malformed` or `401 webhook_signature_invalid`.
- `verifyMetaWebhookChallenge` requires `hub.mode=subscribe`, compares `hub.verify_token` in constant time, rejects control characters or challenges over 512 characters, and throws `403 meta_webhook_challenge_failed` on any mismatch.
