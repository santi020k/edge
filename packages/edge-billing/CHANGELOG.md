# @santi020k/edge-billing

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
