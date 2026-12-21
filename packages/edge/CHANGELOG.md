# @santi020k/edge

Until 0.5.0 each area shipped as its own package (`@santi020k/edge-core`, `@santi020k/edge-guard`, and so on). Their
history is kept below under each version, grouped by the subpath that now holds the code.

## 1.0.0

### Major Changes

- Stabilize the eight Edge runtime imports and the separate Node testing package. In `@santi020k/edge/core`, stream uploads once in Node and Workers and ignore malformed retry delays. Use preflight exit statuses and issue keys for automation. Reports use fixed reasons to keep custom schema messages private. Update Edge Testing alongside Edge. ([#14](https://github.com/santi020k/edge/pull/14))

## 0.9.0

### Minor Changes

- Set `timeoutMs` on `readBodyBytes` or `readJsonBody` to stop a stalled upload with `408 body_timeout`. Both readers now honor request cancellation and preserve bytes when a producer reuses its buffer. Edge Testing's `createFetchMock` honors cancellation during upload and while waiting for a response. ([#12](https://github.com/santi020k/edge/pull/12))

## 0.8.0

### Minor Changes

- Set `totalTimeoutMs` on `safeFetch` to limit attempts and retry delays together. Caller cancellation stops pending retries. Body readers reject a consumed or locked stream with `invalid_body` and return size errors without waiting for a cloned stream. ([#10](https://github.com/santi020k/edge/pull/10))

  SQLite tests now roll back each failed migration and its tracking row together. Use the existing migration list to retry from the failed file.

## 0.7.0

### Minor Changes

- Set `requireBody` on Edge body readers to distinguish missing uploads from empty streams. Use `readD1Migrations` with file URLs and `applyMiniflareMigrations` from `@santi020k/edge-testing` to run multiline SQL files and their tracking rows atomically in local D1 tests. ([#8](https://github.com/santi020k/edge/pull/8))

## 0.6.0

### Minor Changes

- `@santi020k/edge/core`: Export `EnvSchema<Output>` for synchronous preflight parsers. `validateEnv` still infers Zod 4 output types, and projects using Edge with Hono alone can now type-check without installing Zod. The `edge-preflight` CLI no longer prints exception messages from schema modules or parsers. ([#4](https://github.com/santi020k/edge/pull/4))

### Patch Changes

- `@santi020k/edge/apple` and `@santi020k/edge/billing`: Reject malformed StoreKit expiry and revocation dates in verified transactions and direct entitlement mappings. Omit absent dates and pass valid dates as non-negative integer epoch milliseconds. ([#6](https://github.com/santi020k/edge/pull/6))

- `@santi020k/edge/billing`: Reject invalid expiry dates before writing an entitlement to D1. Pass `expiresAt` in whole epoch milliseconds, or omit it or pass `null` for access without an expiry. ([#6](https://github.com/santi020k/edge/pull/6))

- `@santi020k/edge/r2`: Reject invalid cleanup limits and grace windows before listing objects. `sweepOrphanObjects` now skips objects with an invalid upload date. Pass a positive integer for `maxDeletes` and non-negative integer milliseconds for `olderThanMs` and the result of `now()`. ([#6](https://github.com/santi020k/edge/pull/6))

## 0.5.0

### Minor Changes

- `@santi020k/edge/apple`: Add createAppStoreConnectTokenGenerator for cached ES256 App Store Connect and StoreKit Server API bearer JWTs, and add createAppleIdJwksCache and verifyAppleIdentityToken for Sign in with Apple RS256 identity-token verification with SHA-256 nonce matching. Accept escaped newline sequences in .p8 private key secrets. ([e1e6310](https://github.com/santi020k/edge/commit/e1e6310a47b2cf7ec8788b19c0a82d2652ff0c7c))

- Add @santi020k/edge/ai for Workers AI: translateText (M2M100, resolves null instead of throwing), generateText (chat models with instructions kept apart from data), checkContent (yes/no content checks that answer unknown on failure), redactContactDetails and truncateGraphemes, and createAiCache with aiCacheKey and AI_CACHE_MIGRATION_SQL to reuse model output from D1 until the model, prompt, or input changes. ([e1e6310](https://github.com/santi020k/edge/commit/e1e6310a47b2cf7ec8788b19c0a82d2652ff0c7c))

- Add @santi020k/edge/push with SSRF-safe browser push endpoint checks (isAllowedWebPushEndpoint), RFC 8292 VAPID ES256 signing (createVapidTokenGenerator), pure Web Crypto RFC 8291 aes128gcm payload encryption (encryptWebPushPayload), Web Push delivery (sendWebPushNotification), Android FCM HTTP v1 delivery with 401 token refresh (createFcmClient, sendFcmNotification), and exponential retry decisions (decidePushRetry). ([e1e6310](https://github.com/santi020k/edge/commit/e1e6310a47b2cf7ec8788b19c0a82d2652ff0c7c))

- `@santi020k/edge/guard`: Add verifyHmacSha256Signature, verifyMetaWebhook, and verifyMetaWebhookChallenge for constant-time raw-body X-Hub-Signature-256 verification and Meta/WhatsApp/Instagram webhook subscription handshakes. ([e1e6310](https://github.com/santi020k/edge/commit/e1e6310a47b2cf7ec8788b19c0a82d2652ff0c7c))

- `@santi020k/edge/core`: Add idempotencyKeys, Hono middleware that runs a request with an Idempotency-Key header once and replays its stored response to every retry within the TTL, refuses a reused key with a different request (422) or one still running (409), and releases the key after a 5xx or thrown error. Add IDEMPOTENCY_MIGRATION_SQL to a D1 migration first. ([e1e6310](https://github.com/santi020k/edge/commit/e1e6310a47b2cf7ec8788b19c0a82d2652ff0c7c))

- `@santi020k/edge/push`: Add createPushSubscriptionStore and PUSH_SUBSCRIPTIONS_MIGRATION_SQL: one D1 table for a user's Web Push, FCM, and APNs devices, and notifySubject to send one notification to all of them, remove the ones the provider reports dead, and return the other failures for decidePushRetry. Add PUSH_SUBSCRIPTIONS_MIGRATION_SQL to a D1 migration first. ([e1e6310](https://github.com/santi020k/edge/commit/e1e6310a47b2cf7ec8788b19c0a82d2652ff0c7c))

- `@santi020k/edge/core`: Add createSecretVault (AES-256-GCM encryption at rest with HKDF-SHA-256, optional AAD tenant binding, and key rotation via previousSecrets and reseal), hashPassword and verifyPassword (Workers-compatible 100,000-iteration PBKDF2-SHA256), safeFetch and parseRetryAfterMs (Workers-safe outbound HTTP with redirect blocking, timeouts, host allowlists, and bounded retries), and createJwksCache and verifyJwksJwt (Web Crypto RS256/ES256 remote JWKS verification). Widen hmacSha256Bytes, hmacSha256Hex, and hmacSha256Base64Url to accept raw Uint8Array payloads. ([e1e6310](https://github.com/santi020k/edge/commit/e1e6310a47b2cf7ec8788b19c0a82d2652ff0c7c))

- Replace the eight runtime packages with one `@santi020k/edge` package that exports each area as a subpath: `@santi020k/edge/core`, `/guard`, `/email`, `/r2`, `/apple`, `/billing`, `/push`, and `/ai`. Install `@santi020k/edge` and change imports such as `from "@santi020k/edge-core"` to `from "@santi020k/edge/core"`; the APIs are unchanged. `hono` stays a peer dependency and `zod` becomes an optional peer, used only for types. Test fixtures stay in `@santi020k/edge-testing`. The `@santi020k/edge-*` runtime packages were never published to npm. ([e1e6310](https://github.com/santi020k/edge/commit/e1e6310a47b2cf7ec8788b19c0a82d2652ff0c7c))

## 0.4.0

### `@santi020k/edge/core` (was `@santi020k/edge-core`)

#### Minor Changes

- Add readJsonBody and readBodyBytes for size-capped JSON and webhook bodies with Standard Schema validation and one 400/413/415 error shape, blockCrossOriginWrites to refuse cross-site writes (CSRF), createSignedToken and verifySignedToken for purpose-bound expiring tokens, createScheduledHandler to route cron triggers to named jobs, and acquireLease and withLease with LEASE_MIGRATION_SQL so a job never overlaps with itself. Add LEASE_MIGRATION_SQL to a D1 migration before using leases. ([9bcd476](https://github.com/santi020k/edge/commit/9bcd476ac0330d56f04371ef6598072c591276ef))

### `@santi020k/edge/apple` (was `@santi020k/edge-apple`)

#### Minor Changes

- `sendApnsNotification` reports `BadDeviceToken` and `DeviceTokenNotForTopic` as `rejected` instead of `invalid_token`, so `decideApnsRetry` no longer deletes device tokens when the cause is a wrong `topic` or `sandbox` setting that affects every token. Only 410 `Unregistered` drops a token. ([770ccfb](https://github.com/santi020k/edge/commit/770ccfb8719efa870c2a22295474a4bdb98478dc))

### `@santi020k/edge/billing` (was `@santi020k/edge-billing`)

#### Minor Changes

- Add createGoogleServiceAccountTokenSource: cached OAuth access tokens for any Google API scope, such as FCM or Cloud Storage, from a service account key. The Google Play Developer API client now uses it and keeps its own error codes. ([8fd50d9](https://github.com/santi020k/edge/commit/8fd50d94348f140003171bcba272bd716226dbf1))

- The entitlement ledger keeps one state per source (a subscription, purchase token or `originalTransactionId`) in the new `edge_billing_entitlement_sources` table, and a subject has a product while any source grants it. A late event for a replaced Play token, an old subscription or an App Store bundle change no longer removes access another source provides, and at an equal event time an access-ending state wins. New `forgetWebhookEvent` lets a failed handler hand the event back to the provider's retry. The 0.3.0 table `edge_billing_entitlements` is no longer read; the README has a one-line copy statement. The App Store recipe now requires the environment and the user's `appAccountToken`. ([93fc717](https://github.com/santi020k/edge/commit/93fc717090cc46b05a65e4c72a3b291cf4b28788))

## 0.3.0

### `@santi020k/edge/core` (was `@santi020k/edge-core`)

#### Minor Changes

- Add the deploy and observability pieces from the original plan: ([a84e939](https://github.com/santi020k/edge/commit/a84e939d4fea988cf1355b81d2e22eaf4564d501))

  - `edge-preflight` CLI: validates the environment against the Zod schema a module exports (`--schema`), from `process.env` and `.dev.vars`-style files (`--env-file`), and prints variable names and reasons only. `parseEnvFile` is the parser it uses.
  - `createD1SchemaProbe`: a `/health` probe that fails until the listed tables exist and the expected Wrangler migration is applied. `database` can be a function of the request context, such as `(c) => c.env.DB`.
  - `requestLogger`: one structured `request` record per request (method, path, status, duration, request ID, `CF-Ray`, colo), never the query string.
  - `createSortableId` and `parseSortableId`: prefixed, time-ordered, ULID-compatible IDs.

### `@santi020k/edge/guard` (was `@santi020k/edge-guard`)

#### Minor Changes

- Add KV and Durable Object rate-limit stores and the Cloudflare Rate Limiting binding: ([e3fb84b](https://github.com/santi020k/edge/commit/e3fb84bfbbf4a44026cedb415faef62fc956699b))

  - `createKvRateLimitStore` for low-rate limits on long windows.
  - `createDurableObjectRateLimitStore` with `RateLimitDurableObject`, an exact per-key counter that deletes its bucket with an alarm when the window ends.
  - `createRateLimitBindingMiddleware` for Cloudflare's `ratelimits` binding.

  All of them hash client keys with your HMAC secret first.

### `@santi020k/edge/email` (was `@santi020k/edge-email`)

#### Minor Changes

- `createEmailPreviewHandler` serves a local inbox viewer for `createLocalMemoryTransport`: a list of captured messages, each message's headers, its HTML in a sandboxed frame, and its plain text. It answers only `localhost`, `127.0.0.1`, and `[::1]`. ([e347091](https://github.com/santi020k/edge/commit/e34709113dc99155bf9db03f0f143eca92a840bf))

### `@santi020k/edge/r2` (was `@santi020k/edge-r2`)

#### Minor Changes

- `deleteOwnerObjects` deletes every object one owner has across namespaces, in bounded batches, for account deletion. It validates the owner and namespaces so a crafted owner ID can never widen the prefix to other owners. ([c210389](https://github.com/santi020k/edge/commit/c21038997eb7d09038e3cf2e9ef015d85a4ccddd))

### `@santi020k/edge/apple` (was `@santi020k/edge-apple`)

#### Minor Changes

- Add `verifyAppStoreServerNotification` for App Store Server Notifications V2, `verifyAppStoreSignedRenewalInfo`, an App Store Server API client (`createAppStoreServerApiClient`) that verifies every signed payload it returns, and `decideApnsRetry` for APNs delivery retries. Verified transactions now also include optional fields such as `appAccountToken`, `purchaseDate` and `type` when Apple sends them. ([b59e36e](https://github.com/santi020k/edge/commit/b59e36eaf62f11b999e8bfcbd52c1650f76dcf15))

### `@santi020k/edge/billing` (was `@santi020k/edge-billing`)

#### Minor Changes

- Add Google Play billing. `verifyGooglePubSubPushRequest` (with `createGoogleJwksCache`) authenticates Pub/Sub push requests, `parseGooglePlayNotification` decodes real-time developer notifications, and `createGooglePlayDeveloperApiClient` reads and acknowledges purchases with a service account. `googlePlaySubscriptionToEntitlement` and `appStoreTransactionToEntitlement` map store state to `upsertEntitlement` input. ([6262945](https://github.com/santi020k/edge/commit/6262945eb1d0ff3c79847f29c1f6a3050da8a98e))

## 0.2.0

### `@santi020k/edge/core` (was `@santi020k/edge-core`)

#### Patch Changes

- Harden the shared primitives: `base64UrlDecode` rejects malformed input, `createErrorHandler` keeps Hono `HTTPException` client errors in the error envelope and survives a throwing `onError` reporter, `EdgeError` accepts a `cause` that is never serialized, logs redact nested arrays and more secret-like keys, env validation messages never echo the offending value, and `strictCors` always sends `Vary: Origin` and compares origins case-insensitively.

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

### `@santi020k/edge/guard` (was `@santi020k/edge-guard`)

#### Minor Changes

- Cache Cloudflare Access signing keys and prune expired rate-limit buckets.

    - `createAccessJwksCache` reuses imported keys for a TTL (300 seconds by default), fetches again on an unknown `kid` after a cooldown, coalesces concurrent fetches and never caches failures. `createCloudflareAccessMiddleware` caches by default, and `verifyCloudflareAccessJwt` accepts a `jwksCache`.
    - `pruneExpiredRateLimits` deletes expired D1 rate-limit buckets in bounded batches, for a Cron Trigger.
    - Turnstile rejects tokens over 2048 characters, and the rate limiter rejects invalid limits and windows.

#### Patch Changes

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

### `@santi020k/edge/email` (was `@santi020k/edge-email`)

#### Patch Changes

- `createLocalMemoryTransport` requires a localhost `origin` on every construction, and messages reject header-injection control characters, list separators in a single address, and more than 50 recipients.

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

### `@santi020k/edge/r2` (was `@santi020k/edge-r2`)

#### Patch Changes

- Match complete magic-byte signatures, validate `maxBytes` and token lifetimes, parse signed-token claims defensively, serve only inline-safe content types inline, and chunk orphan deletes to the R2 limit of 1000 keys per request.

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

### `@santi020k/edge/apple` (was `@santi020k/edge-apple`)

#### Minor Changes

- Verify StoreKit 2 JWS `x5c` chains to Apple Root CA - G3 with Web Crypto only. `verifyAppleSignedJws` checks the pinned root fingerprint, the Apple WWDR and leaf marker extensions, every signature in the chain, and certificate validity at the payload `signedDate`, so real App Store transactions verify without a caller-supplied key.

    - **Breaking:** the `publicKey` option of `verifyAppStoreSignedTransaction` is now `trustedPublicKey` and is optional. When given, it must be a P-256 key and the chain is skipped.
    - A chain that fails validation is rejected with `apple_certificate_invalid` (HTTP 401).

#### Patch Changes

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

### `@santi020k/edge/billing` (was `@santi020k/edge-billing`)

#### Minor Changes

- Ignore out-of-order entitlement events, so a delayed renewal can no longer undo a refund. The entitlement table stores the provider event time and an upsert applies only when its `eventAt` is not older than the stored one.

    - **Breaking:** `upsertEntitlement` requires `eventAt` (epoch milliseconds from the provider event, such as Stripe `created * 1000` or Paddle `occurred_at`) and now returns whether the row changed.
    - **Breaking:** `BILLING_MIGRATION_SQL` adds `event_at INTEGER NOT NULL` to `edge_billing_entitlements`.

#### Patch Changes

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

## 0.1.0

### `@santi020k/edge/core` (was `@santi020k/edge-core`)

#### Minor Changes

- Initial release.

### `@santi020k/edge/guard` (was `@santi020k/edge-guard`)

#### Minor Changes

- Initial release.

### `@santi020k/edge/email` (was `@santi020k/edge-email`)

#### Minor Changes

- Initial release.

### `@santi020k/edge/r2` (was `@santi020k/edge-r2`)

#### Minor Changes

- Initial release.

### `@santi020k/edge/apple` (was `@santi020k/edge-apple`)

#### Minor Changes

- Initial release.

### `@santi020k/edge/billing` (was `@santi020k/edge-billing`)

#### Minor Changes

- Initial release.
