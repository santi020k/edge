# `@santi020k/edge-r2`

Private Cloudflare R2 media helpers with strict safety boundaries:

- `sniffMimeType` & `validateUpload`: Verifies magic bytes for PNG, JPEG, WebP, GIF, and PDF uploads against declared MIME types and byte limits.
- `buildScopedObjectKey`: Constructs traversal-safe keys scoped by namespace and owner.
- `createSignedObjectToken` & `verifySignedObjectToken`: Expiring HMAC-SHA256 tokens for direct Worker upload/read endpoints.
- `serveProtectedObject`: Streams R2 objects with `Cache-Control: no-store`, `ETag`/`304`, and `X-Content-Type-Options: nosniff`.
- `sweepOrphanObjects`: Bounded cron cleanup for unreferenced objects older than a grace window.

## Install

```sh
pnpm add @santi020k/edge-r2 @santi020k/edge-core
```
