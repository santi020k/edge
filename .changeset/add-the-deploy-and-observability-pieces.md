---
"@santi020k/edge-core": minor
---

Add the deploy and observability pieces from the original plan:

- `edge-preflight` CLI: validates the environment against the Zod schema a module exports (`--schema`), from `process.env` and `.dev.vars`-style files (`--env-file`), and prints variable names and reasons only. `parseEnvFile` is the parser it uses.
- `createD1SchemaProbe`: a `/health` probe that fails until the listed tables exist and the expected Wrangler migration is applied. `database` can be a function of the request context, such as `(c) => c.env.DB`.
- `requestLogger`: one structured `request` record per request (method, path, status, duration, request ID, `CF-Ray`, colo), never the query string.
- `createSortableId` and `parseSortableId`: prefixed, time-ordered, ULID-compatible IDs.
