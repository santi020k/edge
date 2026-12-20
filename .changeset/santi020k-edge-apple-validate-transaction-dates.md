---
"@santi020k/edge": patch
---

`@santi020k/edge/apple` and `@santi020k/edge/billing`: Reject malformed StoreKit expiry and revocation dates in verified transactions and direct entitlement mappings. Omit absent dates and pass valid dates as non-negative integer epoch milliseconds.
