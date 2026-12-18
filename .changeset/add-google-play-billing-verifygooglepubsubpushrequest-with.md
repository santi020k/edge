---
"@santi020k/edge-billing": minor
---

Add Google Play billing. `verifyGooglePubSubPushRequest` (with `createGoogleJwksCache`) authenticates Pub/Sub push requests, `parseGooglePlayNotification` decodes real-time developer notifications, and `createGooglePlayDeveloperApiClient` reads and acknowledges purchases with a service account. `googlePlaySubscriptionToEntitlement` and `appStoreTransactionToEntitlement` map store state to `upsertEntitlement` input.
