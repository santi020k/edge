# `@santi020k/edge-email`

Transactional email delivery and accessible bilingual HTML/text rendering for Cloudflare Workers:

- `createResendTransport`: Resend HTTP API client with idempotency key support and redacted delivery audit hooks.
- `createLocalMemoryTransport`: In-memory inbox strictly guarded to localhost origins for development and tests.
- `renderTransactionalEmail`: Accessible, escaped EN/ES HTML + plain-text email layout.

## Install

```sh
pnpm add @santi020k/edge-email @santi020k/edge-core
```
