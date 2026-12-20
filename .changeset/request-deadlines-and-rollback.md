---
"@santi020k/edge": minor
"@santi020k/edge-testing": minor
---

Set `totalTimeoutMs` on `safeFetch` to limit attempts and retry delays together. Caller cancellation stops pending retries. Body readers reject a consumed or locked stream with `invalid_body` and return size errors without waiting for a cloned stream.

SQLite tests now roll back each failed migration and its tracking row together. Use the existing migration list to retry from the failed file.
