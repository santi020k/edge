---
"@santi020k/edge": minor
---

Add @santi020k/edge/push with SSRF-safe browser push endpoint checks (isAllowedWebPushEndpoint), RFC 8292 VAPID ES256 signing (createVapidTokenGenerator), pure Web Crypto RFC 8291 aes128gcm payload encryption (encryptWebPushPayload), Web Push delivery (sendWebPushNotification), Android FCM HTTP v1 delivery with 401 token refresh (createFcmClient, sendFcmNotification), and exponential retry decisions (decidePushRetry).
