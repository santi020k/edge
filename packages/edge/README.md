<p align="center">
  <a href="https://edge.santi020k.com/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/santi020k/edge/main/docs/assets/readme/workspace-dark.svg">
      <img src="https://raw.githubusercontent.com/santi020k/edge/main/docs/assets/readme/workspace-light.svg" alt="Edge by santi020k — Shared edge policy. App-owned state." width="1200">
    </picture>
  </a>
</p>

# `@santi020k/edge`

Reusable Cloudflare Workers and Hono primitives with application-owned state. One package, one version, and one
subpath per area, so a Worker imports only what it uses and bundles nothing else.

Run `npm install @santi020k/edge hono@4` in your Worker project.
Add `@santi020k/edge-testing` as a development dependency for local fixtures.

| Import                    | What it holds                                                                                                                                                                                                                            | Guide                      |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `@santi020k/edge/core`    | Env preflight and the `edge-preflight` CLI, error envelopes, JSON bodies, CSRF checks, signed tokens, `Idempotency-Key` replay, secret vault, PBKDF2 passwords, `safeFetch`, JWKS, cron leases, health probes, CORS, logs, sortable IDs. | [core](docs/core.md)       |
| `@santi020k/edge/guard`   | HMAC-hashed rate limits on D1, Durable Objects, KV, or the Rate Limiting binding, Turnstile, Cloudflare Access, and HMAC and Meta webhook checks.                                                                                        | [guard](docs/guard.md)     |
| `@santi020k/edge/email`   | Resend and localhost memory transports, a local inbox preview, and accessible bilingual (EN/ES) transactional templates.                                                                                                                 | [email](docs/email.md)     |
| `@santi020k/edge/r2`      | Magic-byte upload validation, scoped keys, signed tokens, `no-store` streaming, orphan sweeps, and account-deletion cleanup.                                                                                                             | [r2](docs/r2.md)           |
| `@santi020k/edge/apple`   | StoreKit 2 and App Store Server Notification V2 verification, App Store Server and Connect API auth, Sign in with Apple, and APNs.                                                                                                       | [apple](docs/apple.md)     |
| `@santi020k/edge/billing` | Stripe, Paddle, Lemon Squeezy, and Google Play verification, a Google service account token source, and an idempotent D1 entitlement ledger.                                                                                             | [billing](docs/billing.md) |
| `@santi020k/edge/push`    | Web Push (VAPID, RFC 8291 encryption), FCM HTTP v1, retry decisions, and a D1 store that notifies every device of a user.                                                                                                                | [push](docs/push.md)       |
| `@santi020k/edge/ai`      | Workers AI translation, chat generation, and yes/no content checks that fail soft, prompt redaction, and a hash-keyed D1 output cache.                                                                                                   | [ai](docs/ai.md)           |

`hono` is a peer dependency: any 4.x release from 4.13.16, or 5.x. Install `zod` only when your own schemas use it. Both `validateEnv` and the
`edge-preflight` CLI accept Zod 4 schemas and synchronous parsers that implement [`EnvSchema`](docs/core.md#deploy-preflight).
Test fixtures live in the separate [`@santi020k/edge-testing`](https://edge.santi020k.com/packages/testing/)
package because they import Node built-ins that must never reach a Worker.

Every subpath uses only Web Standard APIs, so it runs the same in Cloudflare `workerd` and Node.js 22.23.4+. Each
application still owns its D1 database, reviewed migrations, R2 buckets, secrets, and keys; sharing this package never
shares state between applications.

## Upgrading from 0.9

Keep the same eight imports, Hono 4 or 5 and existing D1 migrations. For automation, use the
`edge-preflight` exit status, `ok` and issue keys. Validation messages are now fixed descriptions
so custom schema errors cannot echo input values. Set retries to zero for streamed uploads.
If you use `@santi020k/edge-testing`, update it alongside the runtime in development dependencies.

Documentation: [edge.santi020k.com](https://edge.santi020k.com). License: MIT.
