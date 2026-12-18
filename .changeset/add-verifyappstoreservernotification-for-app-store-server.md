---
"@santi020k/edge-apple": minor
---

Add `verifyAppStoreServerNotification` for App Store Server Notifications V2, `verifyAppStoreSignedRenewalInfo`, an App Store Server API client (`createAppStoreServerApiClient`) that verifies every signed payload it returns, and `decideApnsRetry` for APNs delivery retries. Verified transactions now also include optional fields such as `appAccountToken`, `purchaseDate` and `type` when Apple sends them.
