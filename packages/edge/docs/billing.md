# `@santi020k/edge/billing`

Billing webhook verification, Google Play notifications and a D1 entitlement ledger for Cloudflare Workers:

- **Webhook verifiers** (Web Crypto HMAC-SHA256, constant-time comparison):
  - `verifyStripeWebhook`: `Stripe-Signature` (`t=…,v1=…`), signed over `${t}.${rawBody}`, with a replay window.
  - `verifyPaddleWebhook`: Paddle Billing `Paddle-Signature` (`ts=…;h1=…`), signed over `${ts}:${rawBody}`, with a replay window.
  - `verifyLemonSqueezyWebhook`: `X-Signature`, hex HMAC of the raw body. Lemon Squeezy does not sign a timestamp, so **there is no replay window**; deduplicate by event ID.
- **Google Play** (Web Crypto RS256, no Google SDK):
  - `verifyGooglePubSubPushRequest` and `createGoogleJwksCache`: authenticate the Google-signed OIDC token on a Pub/Sub push request.
  - `parseGooglePlayNotification`: strictly decode the push envelope into a typed real-time developer notification.
  - `createGooglePlayDeveloperApiClient`: read and acknowledge subscription and one-time purchases with a service account.
  - `createGoogleServiceAccountTokenSource`: cached OAuth access tokens for any Google API scope, such as FCM or Cloud Storage, from the same service account code.
- **Store mappings:** `googlePlaySubscriptionToEntitlement` and `appStoreTransactionToEntitlement` turn store state into the provider half of an `upsertEntitlement` call.
- **D1 entitlement ledger:** `BILLING_MIGRATION_SQL` and `createEntitlementLedger(db)` with webhook deduplication (`recordWebhookEventOnce`, `forgetWebhookEvent`), writes ordered per subscription or purchase token (`upsertEntitlement`), and access checks (`getActiveEntitlements`, `hasEntitlement`).

## Install

[Build the local packages](https://edge.santi020k.com/quickstart/#install) and install `@santi020k/edge` with Hono 4.

## Usage

```ts
import { createEntitlementLedger, verifyStripeWebhook } from "@santi020k/edge/billing";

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
  try {
    // … map the event to upsertEntitlement({ eventAt: event.created * 1000, externalRef: subscriptionId, subjectId,
    //   productKey, planKey, provider: "stripe", status, expiresAt })
  } catch (error) {
    await ledger.forgetWebhookEvent("stripe", event.id); // so Stripe's retry processes it again
    throw error;
  }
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
} from "@santi020k/edge/billing";
import { createErrorHandler } from "@santi020k/edge/core";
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
  await ledger.upsertEntitlement({ ...update, productKey: PRODUCT_KEY, subjectId });
  // An upgrade, downgrade or resubscribe replaces linkedPurchaseToken: end it so it cannot outlive this one.
  if (update.status === "active" && subscription.linkedPurchaseToken) {
    await ledger.upsertEntitlement({
      ...update,
      externalRef: subscription.linkedPurchaseToken,
      productKey: PRODUCT_KEY,
      status: "expired",
      subjectId,
    });
  }

  // Google refunds and revokes purchases that stay unacknowledged for three days.
  if (update.status === "active" && subscription.acknowledgementState === "ACKNOWLEDGEMENT_STATE_PENDING") {
    await play.acknowledgeSubscription({ purchaseToken, subscriptionId: update.planKey });
  }
  return context.body(null, 204);
});
```

The handler is idempotent: it always reads the current state from Google, and `upsertEntitlement` ignores writes older
than the stored `eventAt` of the same purchase token. Redelivered messages are therefore harmless. If you also want to skip duplicate API reads,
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
arrive with a newer event time than the new token's purchase. The ledger keeps every purchase token as its own source,
so those notifications change only the old token, in whatever order they arrive; the user keeps access through the new
one. The example also ends the old token when the new one is active, so a later refund of the new token cannot leave
the old one granting access until its original expiry.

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

### Other Google APIs

The Developer API client gets its access tokens from `createGoogleServiceAccountTokenSource`, which works for any API a
service account can call. Send an FCM message with it, for example:

```ts
import { createGoogleServiceAccountTokenSource } from "@santi020k/edge/billing";

const fcm = createGoogleServiceAccountTokenSource({
  scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  serviceAccount: { clientEmail: env.FCM_CLIENT_EMAIL, privateKeyPem: env.FCM_PRIVATE_KEY },
});

const send = async (accessToken: string) =>
  fetch(`https://fcm.googleapis.com/v1/projects/${env.FCM_PROJECT_ID}/messages:send`, {
    body: JSON.stringify({ message: { notification: { title: "Ready" }, token: deviceToken } }),
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    method: "POST",
  });

const token = await fcm.getAccessToken();
let response = await send(token);
if (response.status === 401) {
  fcm.forget(token); // Revoked or rotated: the next call exchanges a new one.
  response = await send(await fcm.getAccessToken());
}
```

Keep one source per isolate, created on first use rather than per request, so its token cache outlives a request.
Scopes must be `https://` URLs. It caches, refreshes, and validates exactly like the Developer API client, but reports 503
`google_auth_unavailable`, 502 `google_auth_failed` (with `details.upstreamStatus` and `details.oauthError`), and 500
`google_service_account_invalid`.

## App Store

`appStoreTransactionToEntitlement(transaction, { now? })` reads `productId`, `originalTransactionId`, `expiresDate`,
`revocationDate` and `signedDate` from a decoded StoreKit transaction, so it accepts the payloads that
`@santi020k/edge/apple` verifies without depending on it. A transaction with `revocationDate` maps to `revoked`, one
whose `expiresDate` has passed to `expired`, and any other to `active` (with no expiry for non-consumables). `eventAt`
is `signedDate`, which must be present.

A signed transaction your app posts after a purchase proves that someone bought the product, not who. Require the
environment you serve, or a TestFlight tester's free Sandbox purchase unlocks production, and require the
`appAccountToken` your app set to the signed-in user's ID (a UUID), or one receipt can unlock many accounts:

```ts
import { verifyAppStoreSignedTransaction } from "@santi020k/edge/apple";
import { appStoreTransactionToEntitlement, createEntitlementLedger } from "@santi020k/edge/billing";
import { EdgeError } from "@santi020k/edge/core";

const transaction = await verifyAppStoreSignedTransaction({
  allowExpired: true,
  expectedBundleId: "com.example.app",
  expectedEnvironment: "Production", // "Sandbox" on your staging deployment
  jws: signedTransactionInfo,
});
if (transaction.appAccountToken !== userId) {
  throw new EdgeError("This purchase belongs to another account", { code: "purchase_account_mismatch", status: 403 });
}
await createEntitlementLedger(env.DB).upsertEntitlement({
  ...appStoreTransactionToEntitlement(transaction),
  productKey: "doppel",
  subjectId: userId,
});
```

`verifyAppStoreSignedTransaction` rejects revoked transactions. Refunds, revocations, renewals and expiries arrive as
App Store Server Notifications: `verifyAppStoreServerNotification` checks the bundle, environment and app, and returns
the verified transaction to map the same way. The
[`@santi020k/edge/apple` guide](https://edge.santi020k.com/packages/apple/#app-store-server-notifications-v2) has the route.

## Importing existing entitlements

Check the units of each source column. A Unix timestamp in seconds is a valid integer, but passing it directly as
milliseconds makes a recent subscription look decades old. Convert seconds once at the application boundary.
Keep StoreKit and Google Play timestamps that already use milliseconds unchanged.

For an application that stores seconds and uses `grace_period` for temporary access, map the fields explicitly.
Check the source values before conversion. Preserve a missing expiry only for a known permanent grant.

```ts
function ledgerFields(row: {
  eventSeconds: number;
  expirySeconds: number | null;
  status: "active" | "grace_period" | "expired" | "revoked";
}) {
  return {
    eventAt: row.eventSeconds * 1000,
    expiresAt: row.expirySeconds === null ? null : row.expirySeconds * 1000,
    status: row.status === "grace_period" ? ("grace" as const) : row.status,
  };
}
```

Test the migration on an isolated database. Compare the old and new access checks one millisecond before expiry
and at expiry, then replay a webhook to confirm it is skipped. Keep the original tables available for rollback.

## Behavior and limits

- Verification failures throw `EdgeError` with status `401` and code `billing_signature_malformed`, `billing_signature_invalid`, or `billing_webhook_stale`.
- Every `v1` / `h1` value is compared (so secret rotation works) without short-circuiting; other schemes such as Stripe `v0` are ignored. Timestamps must be plain decimal digits.
- `toleranceSeconds` defaults to 300 and applies in both directions (past and future). It must be a positive finite number. Pass a smaller value if your clocks allow it.
- A replay window only limits how long a captured request stays valid. Use `recordWebhookEventOnce` for exactly-once processing with every provider.
- `recordWebhookEventOnce` marks the event as seen immediately. If your handler fails after that call, call `forgetWebhookEvent` before rethrowing, as the examples do, so the provider's retry is processed rather than skipped.
- The ledger keeps one state per source: `provider` plus `externalRef` (a subscription ID, purchase token or `originalTransactionId`) for a `(subjectId, productKey)`. A subject has the product while any source has status `active` or `grace` and an `expiresAt` (milliseconds) that is null or in the future. So a late cancellation of an old subscription, a superseded Play token or an App Store bundle change never removes access that another source provides.
- Pass `expiresAt` as a non-negative safe integer in epoch milliseconds. Omit it or pass `null` only for access without an expiry. Invalid values, including `NaN` from a failed `Date.parse`, throw `RangeError` before any write.
- `upsertEntitlement` requires `eventAt`, the provider's event time in epoch milliseconds, and skips a write older than the source's stored `eventAt`, returning `false`. A delayed renewal therefore never undoes a later refund or cancellation of the same subscription. At an equal `eventAt` the write applies, so retries are idempotent, unless it would grant access the stored state denies: a refund and a renewal stamped with the same second (Stripe's `created` has one-second resolution) resolve to the refund in either order.
- `getActiveEntitlements(subjectId)` returns one record per product; when several sources grant it, the one that lasts longest represents it. `updatedAt` records when that source was last written.
- `BILLING_MIGRATION_SQL` only uses `CREATE TABLE IF NOT EXISTS`. The ledger's table is `edge_billing_entitlement_sources`; 0.3.0 and earlier wrote `edge_billing_entitlements`, which this release no longer reads. To keep rows written by 0.3.0, copy them once: `INSERT OR IGNORE INTO edge_billing_entitlement_sources SELECT subject_id, product_key, provider, COALESCE(external_ref, ''), plan_key, status, expires_at, event_at, updated_at FROM edge_billing_entitlements;`
