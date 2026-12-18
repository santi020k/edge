# `@santi020k/edge-billing`

Provider-agnostic billing webhook verification and D1 entitlement ledger for Cloudflare Workers:

- **Webhook verifiers (Web Crypto HMAC-SHA256 + constant-time comparison + replay window):**
  - `verifyStripeWebhook` (`Stripe-Signature`)
  - `verifyPaddleWebhook` (`Paddle-Signature`)
  - `verifyLemonSqueezyWebhook` (`X-Signature`)
- **D1 entitlement ledger:** `BILLING_MIGRATION_SQL` and `createEntitlementLedger(db)` with idempotent webhook deduplication (`recordWebhookEventOnce`), normalized entitlements (`upsertEntitlement`), and active access checks (`getActiveEntitlements`, `hasEntitlement`).

## Install

```sh
pnpm add @santi020k/edge-billing @santi020k/edge-core
```
