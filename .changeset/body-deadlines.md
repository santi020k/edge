---
"@santi020k/edge": minor
"@santi020k/edge-testing": minor
---

Set `timeoutMs` on `readBodyBytes` or `readJsonBody` to stop a stalled upload with `408 body_timeout`. Both readers now honor request cancellation and preserve bytes when a producer reuses its buffer. Edge Testing's `createFetchMock` honors cancellation during upload and while waiting for a response.
