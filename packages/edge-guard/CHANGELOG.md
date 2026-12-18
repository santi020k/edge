# @santi020k/edge-guard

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
