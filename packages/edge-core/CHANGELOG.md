# @santi020k/edge-core

## 0.3.0

### Minor Changes

- Add the deploy and observability pieces from the original plan: ([a84e939](https://github.com/santi020k/edge/commit/a84e939d4fea988cf1355b81d2e22eaf4564d501))

  - `edge-preflight` CLI: validates the environment against the Zod schema a module exports (`--schema`), from `process.env` and `.dev.vars`-style files (`--env-file`), and prints variable names and reasons only. `parseEnvFile` is the parser it uses.
  - `createD1SchemaProbe`: a `/health` probe that fails until the listed tables exist and the expected Wrangler migration is applied. `database` can be a function of the request context, such as `(c) => c.env.DB`.
  - `requestLogger`: one structured `request` record per request (method, path, status, duration, request ID, `CF-Ray`, colo), never the query string.
  - `createSortableId` and `parseSortableId`: prefixed, time-ordered, ULID-compatible IDs.

## 0.2.0

### Patch Changes

- Harden the shared primitives: `base64UrlDecode` rejects malformed input, `createErrorHandler` keeps Hono `HTTPException` client errors in the error envelope and survives a throwing `onError` reporter, `EdgeError` accepts a `cause` that is never serialized, logs redact nested arrays and more secret-like keys, env validation messages never echo the offending value, and `strictCors` always sends `Vary: Origin` and compares origins case-insensitively.

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

## 0.1.0

### Minor Changes

- Initial release.
