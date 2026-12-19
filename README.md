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
</p>

## Packages

| Package                                                      | Responsibility                                                                                                                                                                                                        |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@santi020k/edge-core`](packages/edge-core/README.md)       | Env preflight and the `edge-preflight` CLI, error envelopes, JSON bodies, CSRF checks, signed tokens, cron jobs with D1 leases, `/health` with a D1 schema probe, security headers, CORS, request logs, sortable IDs. |
| [`@santi020k/edge-guard`](packages/edge-guard/README.md)     | HMAC-hashed rate limits on D1, Durable Objects, KV, or the Rate Limiting binding, Turnstile verification, and Cloudflare Access JWKS middleware.                                                                      |
| [`@santi020k/edge-email`](packages/edge-email/README.md)     | Resend and localhost memory transports, a local inbox preview, and accessible bilingual (EN/ES) transactional email templates.                                                                                        |
| [`@santi020k/edge-r2`](packages/edge-r2/README.md)           | Magic-byte upload validation, scoped keys, signed tokens, `no-store` streaming, orphan sweeps, and account-deletion cleanup.                                                                                          |
| [`@santi020k/edge-apple`](packages/edge-apple/README.md)     | StoreKit 2 transaction, renewal, and App Store Server Notification V2 verification, an App Store Server API client, and APNs signing with retry decisions.                                                            |
| [`@santi020k/edge-billing`](packages/edge-billing/README.md) | Stripe, Paddle, Lemon Squeezy, and Google Play (Pub/Sub push and Developer API) verification plus an idempotent D1 entitlement ledger.                                                                                |
| [`@santi020k/edge-testing`](packages/edge-testing/README.md) | SQLite-backed D1 that applies Wrangler migrations, R2, KV, and Durable Object fixtures, Turnstile and Resend mocks, a fetch mock, and a test clock.                                                                   |

All seven packages share one fixed release version. Sharing these packages never creates a shared backend or shared
database across applications.

## Workspace

- `packages/edge-*`: the seven fixed-version ESM packages published to npm under `@santi020k/*`.
- `apps/website`: Astro 7 + Lumen UI 6 documentation site prepared for `edge.santi020k.com`.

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
- D1 SQL migrations are additive constants reviewed and owned by each consuming application.

Report vulnerabilities privately through [SECURITY.md](SECURITY.md).

## License

MIT. Copyright 2026 [Santiago Molina](https://santi020k.com). See [LICENSE](LICENSE).
