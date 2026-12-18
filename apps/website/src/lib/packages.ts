import corePackage from "../../../../packages/edge-core/package.json" with { type: "json" };

export const packageVersion = corePackage.version;

export interface EdgePackageSummary {
  exports: readonly string[];
  name: string;
  runtime: "Node 22+ test runtime" | "Web Standard (workerd + Node)";
  summary: string;
  tag: string;
}

export const edgePackages: readonly EdgePackageSummary[] = [
  {
    exports: [
      "validateEnv",
      "EdgeError",
      "createErrorHandler",
      "createHealthRoute",
      "securityHeaders",
      "strictCors",
      "createLogger",
      "hmacSha256Hex",
    ],
    name: "@santi020k/edge-core",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "Typed Zod env preflight, consistent JSON error envelopes, /health probes, security headers, strict CORS, redacted logs, and Web Crypto helpers.",
    tag: "Foundation",
  },
  {
    exports: [
      "createRateLimitMiddleware",
      "createD1RateLimitStore",
      "RATE_LIMIT_MIGRATION_SQL",
      "verifyTurnstileToken",
      "createCloudflareAccessMiddleware",
    ],
    name: "@santi020k/edge-guard",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "HMAC-hashed D1 and memory rate limits that never store raw IP addresses, Turnstile checks with hostname pinning, and Cloudflare Access RS256 JWKS validation.",
    tag: "Abuse & Access",
  },
  {
    exports: [
      "createResendTransport",
      "createLocalMemoryTransport",
      "assertLocalhostOrigin",
      "renderTransactionalEmail",
    ],
    name: "@santi020k/edge-email",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "Header-injection-safe Resend transport with idempotency keys, localhost-guarded dev inbox, and accessible bilingual EN/ES email rendering.",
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
    ],
    name: "@santi020k/edge-r2",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "Magic-byte MIME verification, traversal-safe owner keys, expiring HMAC tokens, no-store ETag streaming, and bounded orphan sweeps.",
    tag: "Storage",
  },
  {
    exports: [
      "verifyAppStoreSignedTransaction",
      "verifyAppleSignedJws",
      "decodeCompactJws",
      "createApnsTokenGenerator",
      "sendApnsNotification",
    ],
    name: "@santi020k/edge-apple",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "StoreKit 2 JWS verification with Apple x5c chain validation, plus pure Web Crypto ES256 APNs JWT signing and dead-token outcome classification.",
    tag: "Apple",
  },
  {
    exports: [
      "verifyStripeWebhook",
      "verifyPaddleWebhook",
      "verifyLemonSqueezyWebhook",
      "BILLING_MIGRATION_SQL",
      "createEntitlementLedger",
    ],
    name: "@santi020k/edge-billing",
    runtime: "Web Standard (workerd + Node)",
    summary:
      "Constant-time Stripe, Paddle, and Lemon Squeezy webhook verifiers paired with an idempotent D1 webhook deduplication and entitlement ledger.",
    tag: "Monetization",
  },
  {
    exports: ["createMockD1Database", "createMockR2Bucket", "createFetchMock", "createTestClock"],
    name: "@santi020k/edge-testing",
    runtime: "Node 22+ test runtime",
    summary:
      "Real in-memory SQLite D1 adapter via node:sqlite, in-memory R2 bucket with ETags and pagination, deterministic fetch mock, and controllable clock.",
    tag: "Testing",
  },
];
