# @santi020k/edge-billing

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
