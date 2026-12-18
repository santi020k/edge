# `@santi020k/edge-billing`

Billing webhook verification, Google Play notifications and a D1 entitlement ledger for Cloudflare Workers:

- **Webhook verifiers** (Web Crypto HMAC-SHA256, constant-time comparison):
  - `verifyStripeWebhook`: `Stripe-Signature` (`t=…,v1=…`), signed over `${t}.${rawBody}`, with a replay window.
  - `verifyPaddleWebhook`: Paddle Billing `Paddle-Signature` (`ts=…;h1=…`), signed over `${ts}:${rawBody}`, with a replay window.
  - `verifyLemonSqueezyWebhook`: `X-Signature`, hex HMAC of the raw body. Lemon Squeezy does not sign a timestamp, so **there is no replay window**; deduplicate by event ID.
- **Google Play** (Web Crypto RS256, no Google SDK):
  - `verifyGooglePubSubPushRequest` and `createGoogleJwksCache`: authenticate the Google-signed OIDC token on a Pub/Sub push request.
  - `parseGooglePlayNotification`: strictly decode the push envelope into a typed real-time developer notification.
  - `createGooglePlayDeveloperApiClient`: read and acknowledge subscription and one-time purchases with a service account.
- **Store mappings:** `googlePlaySubscriptionToEntitlement` and `appStoreTransactionToEntitlement` turn store state into the provider half of an `upsertEntitlement` call.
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

## Google Play

Google Play publishes real-time developer notifications to a Cloud Pub/Sub topic. A notification only says that a
purchase changed; read the current state with the Play Developer API and store that.

### Set up

1. Create a Pub/Sub topic, give `google-play-developer-notifications@system.gserviceaccount.com` the Pub/Sub Publisher
   role on it, and enter the topic on the Play Console **Monetization setup** page.
2. Create a **push** subscription that posts to your Worker, with authentication enabled. Pick a service account (its
   email is your `PUBSUB_PUSH_SERVICE_ACCOUNT`) and an audience (your `PUBSUB_PUSH_AUDIENCE`). Without an audience,
   Pub/Sub uses the push endpoint URL.
3. For the Developer API, create a service account JSON key, invite that service account in Play Console under
   **Users and permissions** with permission to view financial data and manage orders and subscriptions, and store the
   whole JSON key as a Worker secret.
4. In the Android app, pass a non-identifying account ID (for example an HMAC of your user ID) to
   `BillingFlowParams.Builder.setObfuscatedAccountId`. Google returns it on every read, so the backend can find the user.

### Receive notifications

```ts
import {
  createEntitlementLedger,
  createGoogleJwksCache,
  createGooglePlayDeveloperApiClient,
  type GooglePlayDeveloperApiClient,
  googlePlaySubscriptionToEntitlement,
  parseGooglePlayNotification,
  verifyGooglePubSubPushRequest,
} from "@santi020k/edge-billing";
import { createErrorHandler } from "@santi020k/edge-core";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

type Bindings = {
  DB: D1Database;
  GOOGLE_PLAY_PACKAGE_NAME: string; // "com.example.app"
  GOOGLE_PLAY_SERVICE_ACCOUNT: string; // the service account JSON key (secret)
  PUBSUB_PUSH_AUDIENCE: string;
  PUBSUB_PUSH_SERVICE_ACCOUNT: string;
};

const PRODUCT_KEY = "doppel";
// Module scope: one isolate reuses Google's signing keys and the API access token across requests.
const jwksCache = createGoogleJwksCache();
let playClient: GooglePlayDeveloperApiClient | undefined;

function getPlayClient(env: Bindings): GooglePlayDeveloperApiClient {
  if (!playClient) {
    const key = JSON.parse(env.GOOGLE_PLAY_SERVICE_ACCOUNT) as {
      client_email: string;
      private_key: string;
      private_key_id: string;
    };
    playClient = createGooglePlayDeveloperApiClient({
      packageName: env.GOOGLE_PLAY_PACKAGE_NAME,
      serviceAccount: {
        clientEmail: key.client_email,
        privateKeyId: key.private_key_id,
        privateKeyPem: key.private_key,
      },
    });
  }
  return playClient;
}

const app = new Hono<{ Bindings: Bindings }>();
app.onError(createErrorHandler());

app.post("/webhooks/google-play", bodyLimit({ maxSize: 64 * 1024 }), async (context) => {
  const { env } = context;
  await verifyGooglePubSubPushRequest({
    audience: env.PUBSUB_PUSH_AUDIENCE,
    jwksCache,
    request: context.req.raw,
    serviceAccountEmail: env.PUBSUB_PUSH_SERVICE_ACCOUNT,
  });
  const { notification } = parseGooglePlayNotification(await context.req.text(), {
    expectedPackageName: env.GOOGLE_PLAY_PACKAGE_NAME,
  });

  let purchaseToken: string;
  let revoked = false;
  if (notification.kind === "subscription") {
    purchaseToken = notification.subscriptionNotification.purchaseToken;
    revoked = notification.subscriptionNotification.notificationTypeName === "SUBSCRIPTION_REVOKED";
  } else if (
    notification.kind === "voidedPurchase" &&
    notification.voidedPurchaseNotification.productTypeName === "PRODUCT_TYPE_SUBSCRIPTION"
  ) {
    purchaseToken = notification.voidedPurchaseNotification.purchaseToken;
    revoked = true;
  } else {
    // Test pings, one-time products, refund reviews and payload kinds added later: answer 2xx so Pub/Sub stops retrying.
    return context.body(null, 204);
  }

  const play = getPlayClient(env);
  const subscription = await play.getSubscriptionV2(purchaseToken);
  const subjectId = subscription.externalAccountIdentifiers?.obfuscatedExternalAccountId;
  const update = googlePlaySubscriptionToEntitlement(subscription, {
    eventAt: notification.eventTimeMillis,
    purchaseToken,
    revoked,
  });
  if (!subjectId || !update) {
    return context.body(null, 204); // not linked to a user, or a pending purchase: nothing to grant yet
  }

  const ledger = createEntitlementLedger(env.DB);
  if (update.status !== "active" && update.status !== "grace") {
    const current = (await ledger.getActiveEntitlements(subjectId)).find((row) => row.productKey === PRODUCT_KEY);
    // A newer purchase token (upgrade, downgrade, resubscribe) or another store now provides this entitlement.
    if (current && current.externalRef !== purchaseToken) {
      return context.body(null, 204);
    }
  }
  await ledger.upsertEntitlement({ ...update, productKey: PRODUCT_KEY, subjectId });

  // Google refunds and revokes purchases that stay unacknowledged for three days.
  if (update.status === "active" && subscription.acknowledgementState === "ACKNOWLEDGEMENT_STATE_PENDING") {
    await play.acknowledgeSubscription({ purchaseToken, subscriptionId: update.planKey });
  }
  return context.body(null, 204);
});
```

The handler is idempotent: it always reads the current state from Google, and `upsertEntitlement` ignores writes older
than the stored `eventAt`. Redelivered messages are therefore harmless. If you also want to skip duplicate API reads,
call `recordWebhookEventOnce("google", messageId, …)` only after the work succeeds, because Pub/Sub redelivers a message
whose push failed.

### Subscription states

`googlePlaySubscriptionToEntitlement(subscription, { eventAt, purchaseToken, revoked?, now? })` follows Google's
access rules. `expiresAt` is the latest line item `expiryTime`, `planKey` is that line item's `productId`, and
`externalRef` is the purchase token.

| `subscriptionState`                    | Ledger status            | Why                                                                                                                                |
| -------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ACTIVE`                               | `active`                 | Paid and unexpired.                                                                                                                |
| `CANCELED`                             | `active`                 | Renewal is off, but the user keeps access until `expiryTime`. The ledger's `canceled` would end access early, against Play policy. |
| `IN_GRACE_PERIOD`                      | `grace`                  | A renewal payment failed. Google extends `expiryTime` while the grace period lasts.                                                |
| `ON_HOLD`, `PAUSED`, `EXPIRED`         | `expired`                | No access. A recovery or resume keeps the same purchase token and maps back to `active`.                                           |
| any of the above with `revoked: true`  | `revoked` when no access | Pass `revoked` for `SUBSCRIPTION_REVOKED` and subscription voided purchases. A state that still grants access wins.                |
| `PENDING`, `PENDING_PURCHASE_CANCELED` | `null` (write nothing)   | Nothing was paid. A pending upgrade must not replace the entitlement the user still holds through the old token.                   |

An `ACTIVE`, `CANCELED` or `IN_GRACE_PERIOD` subscription whose `expiryTime` has already passed maps to `expired`.
`UNSPECIFIED` and states this release does not know also return `null`.

**Superseded tokens.** An upgrade, downgrade, resubscribe or prepaid top-up creates a new purchase token, and its
`linkedPurchaseToken` names the token it replaces. Google may still send notifications for the old token, and they can
arrive with a newer event time. Because the ledger keeps one row per `(subjectId, productKey)`, check `externalRef`
before writing a state without access, as the example does, or keep your own table of superseded tokens.

### Google Play behavior and limits

- `verifyGooglePubSubPushRequest` verifies RS256 against `https://www.googleapis.com/oauth2/v3/certs` and requires
  `iss` to be `accounts.google.com` or `https://accounts.google.com`, `aud` to equal `audience` exactly, `email` to
  equal `serviceAccountEmail`, and `email_verified` to be `true`. `exp`, `iat` and `nbf` allow `clockSkewSeconds`
  (default 60, at most 300). Only `RS256` with a `kid` is accepted, so `alg: none` and HMAC key confusion fail.
- Authentication failures throw `EdgeError` 401: `google_pubsub_token_missing`, `google_pubsub_token_malformed`,
  `google_pubsub_token_alg`, `google_pubsub_unknown_kid`, `google_pubsub_invalid_signature`,
  `google_pubsub_invalid_issuer`, `google_pubsub_invalid_audience`, `google_pubsub_invalid_email`,
  `google_pubsub_email_unverified`, `google_pubsub_token_expired` or `google_pubsub_token_not_yet_valid`. A certs
  outage throws 503 `google_certs_unavailable`.
- `createGoogleJwksCache({ ttlSeconds?, refreshCooldownSeconds?, now? })` reuses keys until the response's
  `Cache-Control` max-age (minus `Age`) or `ttlSeconds` (default 3600) runs out, whichever is first. An unknown `kid`
  fetches again at most once per `refreshCooldownSeconds` (default 30). Concurrent misses share one request, and
  failures are not cached. Without a cache, every call fetches the keys.
- `parseGooglePlayNotification(body, { expectedPackageName })` accepts the parsed JSON body or its raw text. `data`
  must be padded standard base64 holding UTF-8 JSON. `eventTimeMillis` (a string from Google) becomes a number, and
  integer `notificationType`, `productType` and `refundType` codes keep their value next to a name (`"UNKNOWN"` for
  codes added after this release). `kind` is `subscription`, `oneTimeProduct`, `voidedPurchase`,
  `pendingRefundReview`, `test` or `unknown`. Malformed input throws 400 `google_play_notification_malformed`, and
  another package throws 400 `google_play_package_mismatch`. Unknown fields are ignored, as Google asks.
- Pub/Sub redelivers every push that does not get a 2xx answer until the message expires. Add a dead-letter topic if a
  poison message must not retry for days.
- `createGooglePlayDeveloperApiClient` needs `serviceAccount.privateKeyPem` in PKCS#8 (`BEGIN PRIVATE KEY`, as in the
  JSON key; escaped `\n` is accepted). It caches the access token until 60 seconds before `expires_in` runs out, shares
  one refresh between concurrent calls, and retries a 401 once with a new token. It provides `getSubscriptionV2`,
  `acknowledgeSubscription`, `getProductPurchase` and `acknowledgeProduct`, with URL-encoded path segments.
- Developer API errors are `EdgeError`s: 400 `google_play_invalid_argument` (empty or oversized input) and
  `google_play_invalid_request`, 404 `google_play_purchase_not_found` (404 or 410 from Google), 502
  `google_play_permission_denied` (401 or 403 from Google), `google_play_auth_failed` (token exchange rejected),
  `google_play_invalid_response`, `google_play_api_error` and `google_play_subscription_incomplete` (the mapping found
  no usable line item), 503 `google_play_rate_limited` (with `Retry-After` when Google sends it) and
  `google_play_unavailable`, and 500 `google_play_service_account_invalid`. `details` holds only the upstream HTTP
  status and Google's status and reason identifiers. Access tokens, assertions, keys and purchase tokens never appear in
  error messages or details.

## App Store

`appStoreTransactionToEntitlement(transaction, { now? })` reads `productId`, `originalTransactionId`, `expiresDate`,
`revocationDate` and `signedDate` from a decoded StoreKit transaction, so it accepts the payloads that
`@santi020k/edge-apple` verifies without depending on it. A transaction with `revocationDate` maps to `revoked`, one
whose `expiresDate` has passed to `expired`, and any other to `active` (with no expiry for non-consumables). `eventAt`
is `signedDate`, which must be present.

```ts
import { verifyAppStoreSignedTransaction } from "@santi020k/edge-apple";
import { appStoreTransactionToEntitlement, createEntitlementLedger } from "@santi020k/edge-billing";

const transaction = await verifyAppStoreSignedTransaction({
  allowExpired: true,
  expectedBundleId: "com.example.app",
  jws: signedTransactionInfo,
});
await createEntitlementLedger(env.DB).upsertEntitlement({
  ...appStoreTransactionToEntitlement(transaction),
  productKey: "doppel",
  subjectId: userId,
});
```

`verifyAppStoreSignedTransaction` rejects revoked transactions. To record a refund or revocation from an App Store
Server Notification, verify its `signedTransactionInfo` with `verifyAppleSignedJws`, check `bundleId`, then map it.

## Behavior and limits

- Verification failures throw `EdgeError` with status `401` and code `billing_signature_malformed`, `billing_signature_invalid`, or `billing_webhook_stale`.
- Every `v1` / `h1` value is compared (so secret rotation works) without short-circuiting; other schemes such as Stripe `v0` are ignored. Timestamps must be plain decimal digits.
- `toleranceSeconds` defaults to 300 and applies in both directions (past and future). It must be a positive finite number. Pass a smaller value if your clocks allow it.
- A replay window only limits how long a captured request stays valid. Use `recordWebhookEventOnce` for exactly-once processing with every provider.
- `recordWebhookEventOnce` marks the event as seen immediately. If your handler can fail after that call, delete the row or make processing idempotent so provider retries are not dropped.
- `upsertEntitlement` requires `eventAt`, the provider's event time in epoch milliseconds, and only writes when it is at least the stored `event_at` for that `(subject_id, product_key)`. A delayed renewal can therefore never undo a later refund or cancellation; the call returns `false` when it skipped a stale event. Equal timestamps apply (last delivery wins), so retries are idempotent. `updated_at` records when the row was last written.
- An entitlement is active when its status is `active` or `grace` and `expires_at` (milliseconds) is null or in the future.
- `BILLING_MIGRATION_SQL` only uses `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`.
