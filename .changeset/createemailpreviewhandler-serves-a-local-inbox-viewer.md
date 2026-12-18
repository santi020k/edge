---
"@santi020k/edge-email": minor
---

`createEmailPreviewHandler` serves a local inbox viewer for `createLocalMemoryTransport`: a list of captured messages, each message's headers, its HTML in a sandboxed frame, and its plain text. It answers only `localhost`, `127.0.0.1`, and `[::1]`.
