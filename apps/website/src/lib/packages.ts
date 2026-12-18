import corePackage from "../../../../packages/edge-core/package.json" with { type: "json" };

export const packageVersion = corePackage.version;

export interface EdgePackageSummary {
  /** One sentence for search results and link previews, at most 160 characters. */
  description: string;
  exports: readonly string[];
  name: string;
  /** Route segment for the package's documentation page: `/packages/<slug>/`. */
  slug: string;
  runtime: "Node 22+ test runtime" | "Web Standard (workerd + Node)";
  summary: string;
  tag: string;
}

export const edgePackages: readonly EdgePackageSummary[] = [
  {
    exports: [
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
      "createScheduledHandler",
      "withLease",
      "requestLogger",
      "createSortableId",
    ],
    description:
      "Zod env preflight, JSON errors and request bodies, CSRF checks, signed tokens, cron jobs with D1 leases, health probes, and request logs for Workers.",
    name: "@santi020k/edge-core",
    slug: "edge-core",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "Typed Zod env preflight with a deploy CLI, JSON error envelopes, size-capped JSON bodies with schema validation, cross-origin write blocking, purpose-bound signed tokens, cron jobs with D1 leases, /health probes, strict CORS, redacted request logs, and sortable IDs.",
    tag: "Foundation",
  },
  {
    exports: [
      "createRateLimitMiddleware",
      "createD1RateLimitStore",
      "createDurableObjectRateLimitStore",
      "createKvRateLimitStore",
      "createRateLimitBindingMiddleware",
      "verifyTurnstileToken",
      "createCloudflareAccessMiddleware",
    ],
    description:
      "HMAC-hashed rate limits on D1, Durable Objects, KV, or the Rate Limiting binding, Turnstile verification, and Cloudflare Access JWT checks for Hono.",
    name: "@santi020k/edge-guard",
    slug: "edge-guard",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "HMAC-hashed rate limits on D1, Durable Objects, KV, or the Rate Limiting binding that never store raw IP addresses, Turnstile checks with hostname pinning, and cached Cloudflare Access JWKS validation.",
    tag: "Abuse & Access",
  },
  {
    exports: [
      "createResendTransport",
      "createLocalMemoryTransport",
      "createEmailPreviewHandler",
      "renderTransactionalEmail",
    ],
    description:
      "Header-injection-safe Resend delivery with idempotency keys, a localhost-only inbox with a browser preview, and accessible EN/ES transactional email.",
    name: "@santi020k/edge-email",
    slug: "edge-email",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "Header-injection-safe Resend transport with idempotency keys, a localhost-only dev inbox with a browser preview, and accessible bilingual EN/ES email rendering.",
    tag: "Delivery",
  },
  {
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
    name: "@santi020k/edge-r2",
    slug: "edge-r2",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "Magic-byte MIME verification, traversal-safe owner keys, expiring HMAC tokens, no-store ETag streaming, bounded orphan sweeps, and account-deletion cleanup.",
    tag: "Storage",
  },
  {
    exports: [
      "verifyAppStoreSignedTransaction",
      "verifyAppStoreSignedRenewalInfo",
      "verifyAppStoreServerNotification",
      "createAppStoreServerApiClient",
      "createApnsTokenGenerator",
      "sendApnsNotification",
      "decideApnsRetry",
    ],
    description:
      "StoreKit 2 JWS verification with Apple certificate chains, App Store Server API helpers, and Web Crypto ES256 APNs tokens for Cloudflare Workers.",
    name: "@santi020k/edge-apple",
    slug: "edge-apple",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "StoreKit 2 transaction, renewal, and App Store Server Notification V2 verification with Apple certificate chains, an App Store Server API client, and Web Crypto APNs signing with retry decisions.",
    tag: "Apple",
  },
  {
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
    name: "@santi020k/edge-billing",
    slug: "edge-billing",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "Constant-time Stripe, Paddle, and Lemon Squeezy webhooks, Google Play push verification and Developer API client, and StoreKit mapping into an idempotent D1 entitlement ledger.",
    tag: "Monetization",
  },
  {
    exports: [
      "createMockD1Database",
      "applyD1Migrations",
      "createMockR2Bucket",
      "createMockKvNamespace",
      "createMockDurableObjectState",
      "createFetchMock",
      "mockTurnstileSiteverify",
      "createTestClock",
    ],
    description:
      "Node 22 fixtures for Worker tests: SQLite-backed D1 that applies Wrangler migrations, R2, KV, Durable Object state, provider mocks, and a clock.",
    name: "@santi020k/edge-testing",
    slug: "edge-testing",
    runtime: "Node 22+ test runtime",
    summary:
      "Real SQLite-backed D1 that applies your Wrangler migrations, R2, KV, and Durable Object fixtures, Turnstile and Resend fetch mocks, and a controllable clock.",
    tag: "Testing",
  },
];
