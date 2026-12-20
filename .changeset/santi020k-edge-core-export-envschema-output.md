---
"@santi020k/edge": minor
---

`@santi020k/edge/core`: Export `EnvSchema<Output>` for synchronous preflight parsers. `validateEnv` still infers Zod 4 output types, and projects using Edge with Hono alone can now type-check without installing Zod. The `edge-preflight` CLI no longer prints exception messages from schema modules or parsers.
