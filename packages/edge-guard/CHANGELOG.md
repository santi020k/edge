# @santi020k/edge-guard

## 0.4.0

### Patch Changes

- Updated dependency: @santi020k/edge-core@0.4.0

## 0.3.0

### Minor Changes

- Add KV and Durable Object rate-limit stores and the Cloudflare Rate Limiting binding: ([e3fb84b](https://github.com/santi020k/edge/commit/e3fb84bfbbf4a44026cedb415faef62fc956699b))

  - `createKvRateLimitStore` for low-rate limits on long windows.
  - `createDurableObjectRateLimitStore` with `RateLimitDurableObject`, an exact per-key counter that deletes its bucket with an alarm when the window ends.
  - `createRateLimitBindingMiddleware` for Cloudflare's `ratelimits` binding.

  All of them hash client keys with your HMAC secret first.

### Patch Changes

- Updated dependency: @santi020k/edge-core@0.3.0

## 0.2.0

### Minor Changes

- Cache Cloudflare Access signing keys and prune expired rate-limit buckets.

    - `createAccessJwksCache` reuses imported keys for a TTL (300 seconds by default), fetches again on an unknown `kid` after a cooldown, coalesces concurrent fetches and never caches failures. `createCloudflareAccessMiddleware` caches by default, and `verifyCloudflareAccessJwt` accepts a `jwksCache`.
    - `pruneExpiredRateLimits` deletes expired D1 rate-limit buckets in bounded batches, for a Cron Trigger.
    - Turnstile rejects tokens over 2048 characters, and the rate limiter rejects invalid limits and windows.

### Patch Changes

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

- Updated dependency: @santi020k/edge-core@0.2.0

## 0.1.0

### Minor Changes

- Initial release.
