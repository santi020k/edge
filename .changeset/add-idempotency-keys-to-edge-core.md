---
"@santi020k/edge": minor
---

`@santi020k/edge/core`: Add idempotencyKeys, Hono middleware that runs a request with an Idempotency-Key header once and replays its stored response to every retry within the TTL, refuses a reused key with a different request (422) or one still running (409), and releases the key after a 5xx or thrown error. Add IDEMPOTENCY_MIGRATION_SQL to a D1 migration first.
