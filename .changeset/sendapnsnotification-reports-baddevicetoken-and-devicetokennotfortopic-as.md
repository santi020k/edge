---
"@santi020k/edge-apple": minor
---

`sendApnsNotification` reports `BadDeviceToken` and `DeviceTokenNotForTopic` as `rejected` instead of `invalid_token`, so `decideApnsRetry` no longer deletes device tokens when the cause is a wrong `topic` or `sandbox` setting that affects every token. Only 410 `Unregistered` drops a token.
