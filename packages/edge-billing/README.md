# `@santi020k/edge-billing`

Billing webhook verification and a D1 entitlement ledger for Cloudflare Workers:

- **Webhook verifiers** (Web Crypto HMAC-SHA256, constant-time comparison):
  - `verifyStripeWebhook`: `Stripe-Signature` (`t=…,v1=…`), signed over `${t}.${rawBody}`, with a replay window.
  - `verifyPaddleWebhook`: Paddle Billing `Paddle-Signature` (`ts=…;h1=…`), signed over `${ts}:${rawBody}`, with a replay window.
  - `verifyLemonSqueezyWebhook`: `X-Signature`, hex HMAC of the raw body. Lemon Squeezy does not sign a timestamp, so **there is no replay window**; deduplicate by event ID.
- **D1 entitlement ledger:** `BILLING_MIGRATION_SQL` and `createEntitlementLedger(db)` with webhook deduplication (`recordWebhookEventOnce`), ordered insert-or-update writes (`upsertEntitlement`), and access checks (`getActiveEntitlements`, `hasEntitlement`).

## Install

```sh
pnpm add @santi020k/edge-billing @santi020k/edge-core
```

## Usage

```ts
import { createEntitlementLedger, verifyStripeWebhook } from "@santi020k/edge-billing";

app.post("/webhooks/stripe", async (context) => {
  const payload = await context.req.text(); // the exact raw body; do not re-serialize parsed JSON
  await verifyStripeWebhook({
    payload,
    secret: context.env.STRIPE_WEBHOOK_SECRET, // the full "whsec_…" string
    signatureHeader: context.req.header("Stripe-Signature") ?? "",
  });

  const event = JSON.parse(payload) as { created: number; id: string; type: string };
  const ledger = createEntitlementLedger(context.env.DB);
  if (!(await ledger.recordWebhookEventOnce("stripe", event.id, event.type))) {
    return context.body(null, 200); // already processed
  }
  // … map the event to upsertEntitlement({ eventAt: event.created * 1000, subjectId, productKey, planKey, provider: "stripe", status, expiresAt })
  return context.body(null, 200);
});
```

## Behavior and limits

- Verification failures throw `EdgeError` with status `401` and code `billing_signature_malformed`, `billing_signature_invalid`, or `billing_webhook_stale`.
- Every `v1` / `h1` value is compared (so secret rotation works) without short-circuiting; other schemes such as Stripe `v0` are ignored. Timestamps must be plain decimal digits.
- `toleranceSeconds` defaults to 300 and applies in both directions (past and future). It must be a positive finite number. Pass a smaller value if your clocks allow it.
- A replay window only limits how long a captured request stays valid. Use `recordWebhookEventOnce` for exactly-once processing with every provider.
- `recordWebhookEventOnce` marks the event as seen immediately. If your handler can fail after that call, delete the row or make processing idempotent so provider retries are not dropped.
- `upsertEntitlement` requires `eventAt`, the provider's event time in epoch milliseconds, and only writes when it is at least the stored `event_at` for that `(subject_id, product_key)`. A delayed renewal can therefore never undo a later refund or cancellation; the call returns `false` when it skipped a stale event. Equal timestamps apply (last delivery wins), so retries are idempotent. `updated_at` records when the row was last written.
- An entitlement is active when its status is `active` or `grace` and `expires_at` (milliseconds) is null or in the future.
- `BILLING_MIGRATION_SQL` only uses `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`.
