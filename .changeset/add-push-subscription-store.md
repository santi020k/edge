---
"@santi020k/edge": minor
---

`@santi020k/edge/push`: Add createPushSubscriptionStore and PUSH_SUBSCRIPTIONS_MIGRATION_SQL: one D1 table for a user's Web Push, FCM, and APNs devices, and notifySubject to send one notification to all of them, remove the ones the provider reports dead, and return the other failures for decidePushRetry. Add PUSH_SUBSCRIPTIONS_MIGRATION_SQL to a D1 migration first.
