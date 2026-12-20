---
"@santi020k/edge": patch
---

`@santi020k/edge/billing`: Reject invalid expiry dates before writing an entitlement to D1. Pass `expiresAt` in whole epoch milliseconds, or omit it or pass `null` for access without an expiry.
