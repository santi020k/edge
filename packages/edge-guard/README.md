# `@santi020k/edge-guard`

Abuse protection and access boundary middleware for Cloudflare Workers and Hono:

- **HMAC-hashed rate limiting:** `createRateLimitMiddleware`, `createD1RateLimitStore`, `createMemoryRateLimitStore`, and `RATE_LIMIT_MIGRATION_SQL`. Never persists raw IP addresses.
- **Turnstile verification:** `verifyTurnstileToken` and `createTurnstileMiddleware` with optional hostname and action pinning.
- **Cloudflare Access JWKS:** `verifyCloudflareAccessJwt` and `createCloudflareAccessMiddleware` using pure Web Crypto RS256 verification.

## Install

```sh
pnpm add @santi020k/edge-guard @santi020k/edge-core hono
```
