<p align="center">
  <a href="README.md">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/hero-dark.svg">
      <img src="docs/assets/readme/hero-light.svg" alt="Edge by santi020k — Shared edge policy. Application-owned state." width="1200" height="360">
    </picture>
  </a>
</p>

<h1 align="center">Edge by santi020k</h1>

<p align="center">Reusable Cloudflare Workers, Hono, D1, R2, Apple, and billing primitives with application-owned state.</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-1c4e8a?style=flat-square" alt="License: MIT"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/workspace-Monorepo-11223a?style=flat-square" alt="Workspace: Monorepo"></a>
</p>

Reusable edge-backend foundation for Santiago-owned Cloudflare Workers and Hono applications. It standardizes the
security-sensitive primitives every Worker repeats outside of authentication: typed environment preflight, error
envelopes, security headers, strict CORS, HMAC-hashed D1 rate limiting, Turnstile and Cloudflare Access verification,
transactional email delivery, protected R2 uploads and cleanup, Apple StoreKit and APNs helpers, and provider-agnostic
billing webhooks with a D1 entitlement ledger.

This repository owns protocol policy and Web-Standard runtime adapters. Every consuming application still owns its own
D1 database, reviewed SQL migrations, R2 buckets, secrets, webhook signing keys, APNs certificates, and domain routes.

<p align="center">
  <a href="https://edge.santi020k.com">Website</a>
  ·
  <a href="#packages">Packages</a>
  ·
  <a href="#develop">Development</a>
  ·
  <a href="#security-boundary">Security</a>
  ·
  <a href="docs/road-to-v1.md">Road to v1</a>
</p>

## Packages

Install [`@santi020k/edge`](https://www.npmjs.com/package/@santi020k/edge) in your Worker project.
Import only the subpaths you use. Add [`@santi020k/edge-testing`](https://www.npmjs.com/package/@santi020k/edge-testing)
as a development dependency if you want Node.js fixtures for D1, R2, KV or HTTP requests.

```sh
npm install @santi020k/edge hono@4
npm install -D @santi020k/edge-testing
```

The [quickstart](https://edge.santi020k.com/quickstart/#install) shows the optional Zod schema and local build steps.

| Import                                                       | Responsibility                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@santi020k/edge/core`](packages/edge/docs/core.md)         | Env preflight and the `edge-preflight` CLI, error envelopes, JSON bodies, CSRF checks, signed tokens, AES-256-GCM secret vault, PBKDF2 passwords, `safeFetch`, JWKS verification, `Idempotency-Key` replay, cron jobs with D1 leases, `/health` probes, security headers, CORS, request logs, sortable IDs. |
| [`@santi020k/edge/guard`](packages/edge/docs/guard.md)       | HMAC-hashed rate limits on D1, Durable Objects, KV, or the Rate Limiting binding, Turnstile verification, Cloudflare Access JWKS middleware, and constant-time HMAC & Meta/WhatsApp webhooks.                                                                                                               |
| [`@santi020k/edge/email`](packages/edge/docs/email.md)       | Resend and localhost memory transports, a local inbox preview, and accessible bilingual (EN/ES) transactional email templates.                                                                                                                                                                              |
| [`@santi020k/edge/r2`](packages/edge/docs/r2.md)             | Magic-byte upload validation, scoped keys, signed tokens, `no-store` streaming, orphan sweeps, and account-deletion cleanup.                                                                                                                                                                                |
| [`@santi020k/edge/apple`](packages/edge/docs/apple.md)       | StoreKit 2 transaction, renewal, and App Store Server Notification V2 verification, App Store Server & Connect API auth, Sign in with Apple verification, and APNs signing with retry decisions.                                                                                                            |
| [`@santi020k/edge/billing`](packages/edge/docs/billing.md)   | Stripe, Paddle, Lemon Squeezy, and Google Play (Pub/Sub push and Developer API) verification plus an idempotent D1 entitlement ledger.                                                                                                                                                                      |
| [`@santi020k/edge/push`](packages/edge/docs/push.md)         | Browser Web Push (VAPID RFC 8292, RFC 8291 `aes128gcm` encryption, SSRF-safe endpoint checks), Android FCM HTTP v1 delivery, exponential push retry decisions, and a D1 subscription store that notifies every device of a user.                                                                            |
| [`@santi020k/edge/ai`](packages/edge/docs/ai.md)             | Workers AI translation, chat generation, and yes/no content checks that fail soft, contact redaction for prompts, and a D1 cache keyed by a hash of the model and input.                                                                                                                                    |
| [`@santi020k/edge-testing`](packages/edge-testing/README.md) | Node-only test fixtures, a separate dev dependency: SQLite-backed D1 that applies Wrangler migrations, R2, KV, and Durable Object fixtures, Turnstile and Resend mocks, ES256/RS256/VAPID/Web Push crypto fixtures, a fetch mock, and a test clock.                                                         |

`hono` is a peer dependency. Install `zod` only if your project uses Zod schemas. Both `validateEnv` and
`edge-preflight` accept Zod 4 or a synchronous parser that implements [`EnvSchema`](packages/edge/docs/core.md#deploy-preflight).
The two packages share one version. Each application keeps its own backend and database.

## Workspace

- `packages/edge`: `@santi020k/edge`, with one folder per subpath in `src/`, its tests in `tests/`, and the guide for
  each subpath in `docs/`.
- `packages/edge-testing`: `@santi020k/edge-testing`, the Node-only test fixtures.
- `apps/website`: Astro 7 + Lumen UI 6 documentation site prepared for `edge.santi020k.com`. Its module pages render
  the guides in `packages/edge/docs` and the `edge-testing` README.

## Develop

Workspace requirements: Node.js 22.23.4 or newer and pnpm 12.30.1.

```sh
pnpm install
pnpm build
pnpm test
```

Run the documentation website locally:

```sh
pnpm dev:website
```

Install the pinned Quality CLI (`4.1.0`) hooks and run the complete verification gate before handoff:

```sh
pnpm hooks:install
pnpm verify
```

`pnpm verify` builds every package, lints and checks formatting with Pawl (Biome), checks Astro templates with Astro
Doctor, checks spelling with Tilde, checks unused exports with Knip, builds the documentation website and deterministic
`@santi020k/og` social cards, audits canonical/Open Graph/structured-data metadata, runs strict TypeScript checks, unit
and SQLite-D1 integration tests, desktop and mobile Playwright accessibility tests, `publint --strict` + `attw`, and
production dependency audits.

## Security boundary

- Runtime packages use only Web Standard APIs (`crypto.subtle`, `fetch`, `Headers`, `Response`) — zero Node-only code in `workerd`.
- Rate-limit keys are derived with HMAC-SHA256 using an app-owned secret; raw IP addresses are never persisted.
- Environment preflight and structured loggers never print secret values.
- Billing webhook verifiers use constant-time comparison. Stripe and Paddle enforce a configurable replay window;
  Lemon Squeezy signs no timestamp, so deduplicate its deliveries with `recordWebhookEventOnce`.
- R2 helpers verify file magic bytes, `buildScopedObjectKey` rejects path traversal, and protected responses default to
  `Cache-Control: no-store`.
- StoreKit JWS verification validates the `x5c` chain to a pinned Apple Root CA - G3 (no OCSP revocation check).
- Web Push enforces an HTTPS browser-provider endpoint allowlist, blocks 3xx redirects (`redirect: "manual"`), and requires RFC 8291 `aes128gcm` encryption whenever a payload is sent.
- Secret vault encryption uses AES-256-GCM with HKDF-SHA-256 key derivation, fresh random IVs, optional tenant/row AAD binding, and key rotation via `previousSecrets`.
- D1 SQL migrations are additive constants reviewed and owned by each consuming application.

Report vulnerabilities privately through [SECURITY.md](SECURITY.md).

## License

MIT. Copyright 2026 [Santiago Molina](https://santi020k.com). See [LICENSE](LICENSE).
