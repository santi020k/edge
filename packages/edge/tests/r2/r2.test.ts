import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMockR2Bucket, createTestClock } from "@santi020k/edge-testing";
import {
  buildScopedObjectKey,
  createSignedObjectToken,
  serveProtectedObject,
  sniffMimeType,
  sweepOrphanObjects,
  validateUpload,
  verifySignedObjectToken,
} from "../../src/r2/index.js";

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

describe("../../src/r2/index.js", () => {
  it("validates upload bytes, prevents MIME spoofing, and builds traversal-safe keys", () => {
    assert.equal(sniffMimeType(PNG_HEADER), "image/png");
    const validated = validateUpload({
      allowedMimeTypes: ["image/png", "image/webp"],
      bytes: PNG_HEADER,
      declaredContentType: "image/png",
      maxBytes: 1024,
    });
    assert.equal(validated.contentType, "image/png");

    assert.throws(() =>
      validateUpload({
        allowedMimeTypes: ["image/png", "image/jpeg"],
        bytes: PNG_HEADER,
        declaredContentType: "image/jpeg",
        maxBytes: 1024,
      }),
    );

    const key = buildScopedObjectKey({ extension: ".PNG", id: "photo_01", namespace: "posts", ownerId: "user_42" });
    assert.equal(key, "posts/user_42/photo_01.png");
    assert.throws(() => buildScopedObjectKey({ extension: "png", namespace: "../etc", ownerId: "user_42" }));
  });

  it("issues and verifies signed object tokens with expiration and action pinning", async () => {
    const clock = createTestClock(1_700_000_000_000);
    const token = await createSignedObjectToken({
      action: "read",
      key: "posts/user_42/photo_01.png",
      now: () => clock.now(),
      secret: "r2-signing-secret",
      ttlSeconds: 120,
    });

    const verified = await verifySignedObjectToken({
      expectedAction: "read",
      now: () => clock.now(),
      secret: "r2-signing-secret",
      token,
    });
    assert.equal(verified.key, "posts/user_42/photo_01.png");

    await assert.rejects(() =>
      verifySignedObjectToken({
        expectedAction: "write",
        now: () => clock.now(),
        secret: "r2-signing-secret",
        token,
      }),
    );

    clock.advance(121_000);
    await assert.rejects(() =>
      verifySignedObjectToken({
        expectedAction: "read",
        now: () => clock.now(),
        secret: "r2-signing-secret",
        token,
      }),
    );
  });

  it("streams a signed upload with no-store and sweeps only old unreferenced objects", async () => {
    const clock = createTestClock(1_700_000_000_000);
    const bucket = createMockR2Bucket(() => clock.date());
    const key = buildScopedObjectKey({ extension: "png", id: "keep", namespace: "media", ownerId: "u1" });
    const { contentType } = validateUpload({ allowedMimeTypes: ["image/png"], bytes: PNG_HEADER, maxBytes: 1024 });
    await bucket.put(key, PNG_HEADER, { httpMetadata: { contentType } });
    await bucket.put("media/u1/orphan-old.png", PNG_HEADER);
    await bucket.put("media/u10/other.png", PNG_HEADER);
    clock.advance(3_600_000);
    await bucket.put("media/u1/orphan-fresh.png", PNG_HEADER);

    const now = () => clock.now();
    const secret = "r2-signing-secret";
    const token = await createSignedObjectToken({ action: "read", key, now, secret, ttlSeconds: 60 });
    const claims = await verifySignedObjectToken({ expectedAction: "read", now, secret, token });
    const response = await serveProtectedObject(bucket, claims.key);
    assert.equal(response.status, 200);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), PNG_HEADER);
    assert.equal(response.headers.get("Content-Type"), contentType);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    const etag = response.headers.get("ETag");

    const notModified = await serveProtectedObject(bucket, claims.key, { ifNoneMatch: etag });
    assert.equal(notModified.status, 304);

    const sweep = await sweepOrphanObjects({
      bucket,
      isReferenced: (candidate) => candidate === key,
      now,
      olderThanMs: 3_600_000,
      prefix: "media/u1/",
    });
    assert.deepEqual(sweep.deleted, ["media/u1/orphan-old.png"]);
    assert.equal(await bucket.head("media/u1/orphan-old.png"), null);
    assert.ok(await bucket.head(key));
    assert.ok(await bucket.head("media/u10/other.png"));
    assert.ok(await bucket.head("media/u1/orphan-fresh.png"));
  });
});
