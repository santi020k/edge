import edgePackage from "../../../../packages/edge/package.json" with { type: "json" };

export const packageVersion = edgePackage.version;

export interface EdgePackageSummary {
  /** Short text for the home page and the social card, where about 75 characters fit two lines. */
  card: string;
  /** One sentence for search results and link previews, at most 160 characters. */
  description: string;
  exports: readonly string[];
  name: string;
  /** Route segment for the documentation page, `/packages/<slug>/`, and the guide file it renders. */
  slug: string;
  runtime: "Node.js 22.23.4+ tests" | "Web Standard (workerd + Node)";
  summary: string;
  tag: string;
}

export const edgePackages: readonly EdgePackageSummary[] = [
  {
    card: "Env checks, error envelopes, CORS, signed tokens and cron leases for Hono.",
    exports: [
      "EnvSchema",
      "validateEnv",
      "edge-preflight",
      "EdgeError",
      "createErrorHandler",
      "createHealthRoute",
      "createD1SchemaProbe",
      "securityHeaders",
      "strictCors",
      "blockCrossOriginWrites",
      "readJsonBody",
      "createSignedToken",
      "createSecretVault",
      "hashPassword",
      "safeFetch",
      "verifyJwksJwt",
      "idempotencyKeys",
      "createScheduledHandler",
      "withLease",
      "requestLogger",
      "createSortableId",
    ],
    description:
      "Env preflight, JSON errors and bodies, CSRF, signed tokens, idempotency keys, AES-GCM vault, PBKDF2, safeFetch, JWKS, cron leases, and health for Workers.",
    name: "@santi020k/edge/core",
    slug: "core",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "Typed environment checks with a deploy CLI, JSON error envelopes, size-capped JSON bodies, CSRF checks, signed tokens, AES-256-GCM secret vault, PBKDF2 password hashing, safeFetch, remote JWKS checks, Idempotency-Key replay on D1, cron leases, /health probes, strict CORS, redacted logs, and sortable IDs.",
    tag: "Foundation",
  },
  {
    card: "Rate limits that never store raw IPs, Turnstile, Access and HMAC webhooks.",
    exports: [
      "createRateLimitMiddleware",
      "createD1RateLimitStore",
      "createDurableObjectRateLimitStore",
      "createKvRateLimitStore",
      "createRateLimitBindingMiddleware",
      "verifyTurnstileToken",
      "createCloudflareAccessMiddleware",
      "verifyMetaWebhook",
      "verifyMetaWebhookChallenge",
      "verifyHmacSha256Signature",
    ],
    description:
      "HMAC-hashed rate limits on D1, Durable Objects, KV, or bindings, Turnstile, Cloudflare Access JWTs, and Meta/HMAC webhook checks for Hono.",
    name: "@santi020k/edge/guard",
    slug: "guard",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "HMAC-hashed rate limits on D1, Durable Objects, KV, or the Rate Limiting binding that never store raw IPs, Turnstile checks with hostname pinning, cached Cloudflare Access JWKS validation, and constant-time Meta/WhatsApp/HMAC webhook verification.",
    tag: "Abuse & Access",
  },
  {
    card: "Resend delivery, a local inbox preview and accessible EN/ES templates.",
    exports: [
      "createResendTransport",
      "createLocalMemoryTransport",
      "createEmailPreviewHandler",
      "renderTransactionalEmail",
    ],
    description:
      "Header-injection-safe Resend delivery with idempotency keys, a localhost-only inbox with a browser preview, and accessible EN/ES transactional email.",
    name: "@santi020k/edge/email",
    slug: "email",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "Header-injection-safe Resend transport with idempotency keys, a localhost-only dev inbox with a browser preview, and accessible bilingual EN/ES email rendering.",
    tag: "Delivery",
  },
  {
    card: "Magic-byte upload checks, owner-scoped keys and signed private downloads.",
    exports: [
      "sniffMimeType",
      "validateUpload",
      "buildScopedObjectKey",
      "createSignedObjectToken",
      "serveProtectedObject",
      "sweepOrphanObjects",
      "deleteOwnerObjects",
    ],
    description:
      "Private Cloudflare R2 media: magic-byte upload checks, owner-scoped keys, signed tokens, no-store streaming, orphan sweeps, and account deletion.",
    name: "@santi020k/edge/r2",
    slug: "r2",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "Magic-byte MIME verification, traversal-safe owner keys, expiring HMAC tokens, no-store ETag streaming, bounded orphan sweeps, and account-deletion cleanup.",
    tag: "Storage",
  },
  {
    card: "StoreKit 2, App Store Server API, Sign in with Apple and APNs.",
    exports: [
      "verifyAppStoreSignedTransaction",
      "verifyAppStoreSignedRenewalInfo",
      "verifyAppStoreServerNotification",
      "createAppStoreServerApiClient",
      "createAppStoreConnectTokenGenerator",
      "verifyAppleIdentityToken",
      "createApnsTokenGenerator",
      "sendApnsNotification",
      "decideApnsRetry",
    ],
    description:
      "StoreKit 2 JWS chains, App Store Server & Connect APIs, Sign in with Apple verification, and Web Crypto ES256 APNs tokens for Cloudflare Workers.",
    name: "@santi020k/edge/apple",
    slug: "apple",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "StoreKit 2 transaction, renewal, and Server Notification V2 verification with Apple certificate chains, App Store Server and Connect API auth, Sign in with Apple identity verification, and Web Crypto APNs signing with retry decisions.",
    tag: "Apple",
  },
  {
    card: "Stripe, Paddle, Lemon Squeezy and Google Play with a D1 entitlement ledger.",
    exports: [
      "verifyStripeWebhook",
      "verifyPaddleWebhook",
      "verifyLemonSqueezyWebhook",
      "verifyGooglePubSubPushRequest",
      "parseGooglePlayNotification",
      "createGooglePlayDeveloperApiClient",
      "createGoogleServiceAccountTokenSource",
      "createEntitlementLedger",
      "BILLING_MIGRATION_SQL",
    ],
    description:
      "Stripe, Paddle, Lemon Squeezy, and Google Play billing verification with an idempotent D1 webhook log and entitlement ledger for Cloudflare Workers.",
    name: "@santi020k/edge/billing",
    slug: "billing",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "Constant-time Stripe, Paddle, and Lemon Squeezy webhooks, Google Play push verification and Developer API client, and StoreKit mapping into an idempotent D1 entitlement ledger.",
    tag: "Monetization",
  },
  {
    card: "Encrypted Web Push, FCM and a D1 store that reaches every device.",
    exports: [
      "isAllowedWebPushEndpoint",
      "createVapidTokenGenerator",
      "encryptWebPushPayload",
      "sendWebPushNotification",
      "createFcmClient",
      "sendFcmNotification",
      "FCM_MESSAGING_SCOPE",
      "decidePushRetry",
      "createPushSubscriptionStore",
    ],
    description:
      "Web Push (VAPID, RFC 8291 encryption, SSRF allowlist), FCM HTTP v1, and a D1 store that notifies every device of a user, for Cloudflare Workers.",
    name: "@santi020k/edge/push",
    slug: "push",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "SSRF-safe browser push endpoint checks, cached RFC 8292 VAPID ES256 signing, pure Web Crypto RFC 8291 aes128gcm encryption, Android FCM HTTP v1 delivery with 401 refresh, exponential retry decisions, and a D1 subscription store that fans one notification out to Web Push, FCM, and APNs and prunes dead targets.",
    tag: "Push",
  },
  {
    card: "Workers AI translation, chat and content checks that fail soft.",
    exports: [
      "translateText",
      "generateText",
      "checkContent",
      "redactContactDetails",
      "truncateGraphemes",
      "createAiCache",
      "aiCacheKey",
    ],
    description:
      "Workers AI translation, chat generation, and yes/no content checks that fail soft, plus prompt redaction and a hash-keyed D1 output cache.",
    name: "@santi020k/edge/ai",
    slug: "ai",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "M2M100 translation with grapheme-safe truncation, Llama chat generation with instructions kept apart from data, yes/no content checks that report unknown instead of guessing, contact redaction for prompts, and a D1 cache keyed by a hash of the model and input.",
    tag: "AI",
  },
  {
    card: "SQLite-backed D1, R2, KV and Durable Object fixtures for Node.js tests.",
    exports: [
      "createMockD1Database",
      "readD1Migrations",
      "applyD1Migrations",
      "applyMiniflareMigrations",
      "createMockR2Bucket",
      "createMockKvNamespace",
      "createMockDurableObjectState",
      "createFetchMock",
      "mockTurnstileSiteverify",
      "createEs256TestSigner",
      "createRs256TestSigner",
      "createVapidTestKeyPair",
      "createWebPushTestSubscription",
      "createTestClock",
    ],
    description:
      "Node 22 fixtures for Worker tests: SQLite-backed D1 migrations, R2, KV, Durable Object state, ES256/RS256/Web Push crypto mocks, fetch mock, and clock.",
    name: "@santi020k/edge-testing",
    slug: "testing",
    runtime: "Node.js 22.23.4+ tests",
    summary:
      "Real SQLite-backed D1 that applies your Wrangler migrations, R2, KV, and Durable Object fixtures, Turnstile, Resend, ES256/RS256 JWKS, and Web Push crypto fixtures, plus a controllable clock.",
    tag: "Testing",
  },
];
