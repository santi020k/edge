# @santi020k/edge-billing

## 0.4.0

### Minor Changes

- Add createGoogleServiceAccountTokenSource: cached OAuth access tokens for any Google API scope, such as FCM or Cloud Storage, from a service account key. The Google Play Developer API client now uses it and keeps its own error codes. ([8fd50d9](https://github.com/santi020k/edge/commit/8fd50d94348f140003171bcba272bd716226dbf1))

- The entitlement ledger keeps one state per source (a subscription, purchase token or `originalTransactionId`) in the new `edge_billing_entitlement_sources` table, and a subject has a product while any source grants it. A late event for a replaced Play token, an old subscription or an App Store bundle change no longer removes access another source provides, and at an equal event time an access-ending state wins. New `forgetWebhookEvent` lets a failed handler hand the event back to the provider's retry. The 0.3.0 table `edge_billing_entitlements` is no longer read; the README has a one-line copy statement. The App Store recipe now requires the environment and the user's `appAccountToken`. ([93fc717](https://github.com/santi020k/edge/commit/93fc717090cc46b05a65e4c72a3b291cf4b28788))

### Patch Changes

- Updated dependency: @santi020k/edge-core@0.4.0

## 0.3.0

### Minor Changes

- Add Google Play billing. `verifyGooglePubSubPushRequest` (with `createGoogleJwksCache`) authenticates Pub/Sub push requests, `parseGooglePlayNotification` decodes real-time developer notifications, and `createGooglePlayDeveloperApiClient` reads and acknowledges purchases with a service account. `googlePlaySubscriptionToEntitlement` and `appStoreTransactionToEntitlement` map store state to `upsertEntitlement` input. ([6262945](https://github.com/santi020k/edge/commit/6262945eb1d0ff3c79847f29c1f6a3050da8a98e))

### Patch Changes

- Updated dependency: @santi020k/edge-core@0.3.0

## 0.2.0

### Minor Changes

- Ignore out-of-order entitlement events, so a delayed renewal can no longer undo a refund. The entitlement table stores the provider event time and an upsert applies only when its `eventAt` is not older than the stored one.

    - **Breaking:** `upsertEntitlement` requires `eventAt` (epoch milliseconds from the provider event, such as Stripe `created * 1000` or Paddle `occurred_at`) and now returns whether the row changed.
    - **Breaking:** `BILLING_MIGRATION_SQL` adds `event_at INTEGER NOT NULL` to `edge_billing_entitlements`.

### Patch Changes

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

- Updated dependency: @santi020k/edge-core@0.2.0

## 0.1.0

### Minor Changes

- Initial release.
