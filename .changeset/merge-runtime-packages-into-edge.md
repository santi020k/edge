---
"@santi020k/edge": minor
---

Replace the eight runtime packages with one `@santi020k/edge` package that exports each area as a subpath: `@santi020k/edge/core`, `/guard`, `/email`, `/r2`, `/apple`, `/billing`, `/push`, and `/ai`. Install `@santi020k/edge` and change imports such as `from "@santi020k/edge-core"` to `from "@santi020k/edge/core"`; the APIs are unchanged. `hono` stays a peer dependency and `zod` becomes an optional peer, used only for types. Test fixtures stay in `@santi020k/edge-testing`. The `@santi020k/edge-*` runtime packages were never published to npm.
