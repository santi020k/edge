---
"@santi020k/edge": patch
---

`@santi020k/edge/r2`: Reject invalid cleanup limits and grace windows before listing objects. `sweepOrphanObjects` now skips objects with an invalid upload date. Pass a positive integer for `maxDeletes` and non-negative integer milliseconds for `olderThanMs` and the result of `now()`.
