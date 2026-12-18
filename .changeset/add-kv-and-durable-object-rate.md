---
"@santi020k/edge-guard": minor
---

Add KV and Durable Object rate-limit stores and the Cloudflare Rate Limiting binding:

- `createKvRateLimitStore` for low-rate limits on long windows.
- `createDurableObjectRateLimitStore` with `RateLimitDurableObject`, an exact per-key counter that deletes its bucket with an alarm when the window ends.
- `createRateLimitBindingMiddleware` for Cloudflare's `ratelimits` binding.

All of them hash client keys with your HMAC secret first.
