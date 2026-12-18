# `@santi020k/edge-r2`

Private Cloudflare R2 media helpers:

- `sniffMimeType` and `validateUpload`: Magic-byte detection for PNG, JPEG, WebP, GIF, and PDF, checked against an allowlist, the declared content type, and a byte limit.
- `buildScopedObjectKey`: Builds `namespace/ownerId/id.ext` keys from strictly validated segments.
- `createSignedObjectToken` and `verifySignedObjectToken`: Expiring HMAC-SHA256 tokens bound to one key and one action (`read` or `write`).
- `serveProtectedObject`: Streams an R2 object with `Cache-Control: private, no-store`, `ETag`/`304`, and `X-Content-Type-Options: nosniff`.
- `sweepOrphanObjects`: Bounded cleanup for unreferenced objects older than a grace window.
- `deleteOwnerObjects`: Bounded deletion of every object one owner has, for account deletion.

## Install

```sh
pnpm add @santi020k/edge-r2 @santi020k/edge-core
```

## Usage

```ts
import { buildScopedObjectKey, serveProtectedObject, validateUpload } from "@santi020k/edge-r2";

app.post("/media", async (context) => {
  const bytes = new Uint8Array(await context.req.arrayBuffer());
  const { contentType } = validateUpload({
    allowedMimeTypes: ["image/png", "image/jpeg", "image/webp"],
    bytes,
    declaredContentType: context.req.header("Content-Type") ?? "",
    maxBytes: 5 * 1024 * 1024,
  });
  const key = buildScopedObjectKey({
    extension: contentType.split("/")[1] ?? "bin",
    namespace: "avatars",
    ownerId: userId,
  });
  await context.env.MEDIA.put(key, bytes, { httpMetadata: { contentType } });
  return context.json({ key }, 201);
});

app.get("/media/:id", async (context) => {
  const key = await lookUpKeyOwnedBy(userId, context.req.param("id")); // authorize first
  return serveProtectedObject(context.env.MEDIA, key, { ifNoneMatch: context.req.header("If-None-Match") ?? null });
});
```

### Account deletion

Delete the owner's objects in bounded batches, for example from a Queue consumer that re-enqueues until it is done:

```ts
import { deleteOwnerObjects } from "@santi020k/edge-r2";

export default {
  async queue(batch: MessageBatch<{ userId: string }>, env: Env) {
    for (const message of batch.messages) {
      const { done } = await deleteOwnerObjects({
        bucket: env.MEDIA,
        maxDeletes: 1000,
        namespaces: ["avatars", "uploads"],
        ownerId: message.body.userId,
      });
      if (done) message.ack();
      else message.retry();
    }
  },
};
```

## Behavior and limits

- Detection is by leading magic bytes only (full 8-byte PNG signature, `GIF87a`/`GIF89a`, `%PDF-`, `RIFF….WEBP`, JPEG SOI). Other formats, including SVG and HTML, return `null` and are rejected. Magic bytes prove the file starts like the claimed format; they do not prove the rest of the file is well-formed or safe. Re-encode images if you need that.
- `validateUpload` errors: `400 r2_empty_upload`, `413 r2_file_too_large`, `415 r2_unsupported_type`, `415 r2_mime_mismatch`. An empty `declaredContentType` skips the declared-type comparison.
- `buildScopedObjectKey` accepts only `[A-Za-z0-9_-]{1,64}` for `namespace`, `ownerId`, and `id`, and `[a-z0-9]{1,10}` for the extension (a leading `.` is stripped and it is lowercased). Dots, slashes, backslashes, percent-encoding, and control characters are rejected, so traversal sequences cannot be formed. `serveProtectedObject` does **not** sanitize or authorize the key you pass; do that yourself.
- Signed tokens are `@santi020k/edge-core` signed tokens with the purpose `edge-r2`: `base64url(claims).base64url(HMAC-SHA256("edge-r2:" + payload))`, compared in constant time. They expire at `exp` (exclusive) and are reusable until then; there is no single-use tracking. `verifySignedObjectToken` returns the `key` the token was issued for: use that key rather than one taken from the request.
- `serveProtectedObject` defaults to `Cache-Control: private, no-store` (`404` responses use `no-store`). Unless you set `contentDisposition`, it serves PNG, JPEG, WebP, GIF, and PDF `inline` and everything else as `attachment`, so stored HTML or SVG cannot render on your origin. `If-None-Match` is compared as a single exact strong ETag.
- `sweepOrphanObjects` deletes at most `maxDeletes` (default 100) keys per run, in batches of at most 1000.
- `deleteOwnerObjects` validates `ownerId` and every namespace like `buildScopedObjectKey` and lists exactly `<namespace>/<ownerId>/`, so an empty or crafted owner ID can never widen the prefix to other owners (`u1` never matches `u10`). It deletes at most `maxDeletes` (default 1000) objects per call and returns `{ deleted, done }`; while `done` is `false`, call it again.
