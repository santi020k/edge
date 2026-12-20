import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMockR2Bucket, createTestClock } from "@santi020k/edge-testing";
import { base64UrlEncode, EdgeError, hmacSha256Base64Url } from "../../src/core/index.js";
import {
  buildScopedObjectKey,
  createSignedObjectToken,
  serveProtectedObject,
  sniffMimeType,
  sweepOrphanObjects,
  validateUpload,
  verifySignedObjectToken,
} from "../../src/r2/index.js";

const bytes = (...values: number[]) => new Uint8Array(values);
const ascii = (value: string) => new TextEncoder().encode(value);

const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00);
const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 0x00);
const WEBP = new Uint8Array([...ascii("RIFF"), 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]);
const GIF = ascii("GIF89a\x01\x00");
const PDF = ascii("%PDF-1.7\n");

describe("magic-byte sniffing", () => {
  it("recognizes each supported signature", () => {
    assert.equal(sniffMimeType(PNG), "image/png");
    assert.equal(sniffMimeType(JPEG), "image/jpeg");
    assert.equal(sniffMimeType(WEBP), "image/webp");
    assert.equal(sniffMimeType(GIF), "image/gif");
    assert.equal(sniffMimeType(ascii("GIF87a")), "image/gif");
    assert.equal(sniffMimeType(PDF), "application/pdf");
  });

  it("rejects partial or look-alike signatures", () => {
    assert.equal(sniffMimeType(ascii("\x89PNG<script>")), null);
    assert.equal(sniffMimeType(ascii("GIF8<html>")), null);
    assert.equal(sniffMimeType(ascii("%PDF")), null);
    assert.equal(sniffMimeType(ascii("RIFF\0\0\0\0WAVE")), null);
    assert.equal(sniffMimeType(ascii("<svg onload=alert(1)>")), null);
    assert.equal(sniffMimeType(new Uint8Array(0)), null);
  });
});

describe("validateUpload", () => {
  const edgeError = (code: string, status: number) => (error: unknown) => {
    assert.ok(error instanceof EdgeError);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return true;
  };

  it("rejects HTML disguised as an image and bytes that contradict the declared type", () => {
    assert.throws(
      () =>
        validateUpload({
          allowedMimeTypes: ["image/png"],
          bytes: ascii("<html><script>alert(1)</script>"),
          declaredContentType: "image/png",
          maxBytes: 1024,
        }),
      edgeError("r2_unsupported_type", 415),
    );
    assert.throws(
      () =>
        validateUpload({
          allowedMimeTypes: ["image/png", "image/gif"],
          bytes: GIF,
          declaredContentType: "image/png",
          maxBytes: 1024,
        }),
      edgeError("r2_mime_mismatch", 415),
    );
    assert.throws(
      () => validateUpload({ allowedMimeTypes: ["image/png"], bytes: PDF, maxBytes: 1024 }),
      edgeError("r2_unsupported_type", 415),
    );
  });

  it("enforces size bounds and accepts declared types with parameters", () => {
    assert.throws(
      () => validateUpload({ allowedMimeTypes: ["image/png"], bytes: new Uint8Array(0), maxBytes: 10 }),
      edgeError("r2_empty_upload", 400),
    );
    assert.throws(
      () => validateUpload({ allowedMimeTypes: ["image/png"], bytes: PNG, maxBytes: 4 }),
      edgeError("r2_file_too_large", 413),
    );
    assert.throws(
      () => validateUpload({ allowedMimeTypes: ["image/png"], bytes: PNG, maxBytes: Number.NaN }),
      RangeError,
    );
    assert.deepEqual(
      validateUpload({
        allowedMimeTypes: ["image/jpeg"],
        bytes: JPEG,
        declaredContentType: "Image/JPEG; charset=binary",
        maxBytes: 1024,
      }),
      { byteLength: JPEG.byteLength, contentType: "image/jpeg" },
    );
  });
});

describe("buildScopedObjectKey traversal protection", () => {
  const base = { extension: "png", id: "photo", namespace: "media", ownerId: "user_1" };
  const attempts: [keyof typeof base, string][] = [
    ["namespace", "../etc"],
    ["namespace", ".."],
    ["namespace", "media/other"],
    ["ownerId", "user_1/../user_2"],
    ["ownerId", "..\\user_2"],
    ["ownerId", "%2e%2e"],
    ["ownerId", "user\u0000"],
    ["ownerId", ""],
    ["ownerId", "a".repeat(65)],
    ["id", "../../secret"],
    ["id", "photo.png"],
    ["extension", "png/../../x"],
    ["extension", "p ng"],
    ["extension", ""],
  ];

  for (const [field, value] of attempts) {
    it(`rejects ${field}=${JSON.stringify(value)}`, () => {
      assert.throws(() => buildScopedObjectKey({ ...base, [field]: value }), EdgeError);
    });
  }

  it("generates a random id when omitted", () => {
    assert.match(
      buildScopedObjectKey({ extension: "png", namespace: "media", ownerId: "user_1" }),
      /^media\/user_1\/[\da-f-]{36}\.png$/u,
    );
  });
});

describe("signed object tokens", () => {
  const secret = "r2-token-secret";
  const clock = createTestClock(1_700_000_000_000);
  const now = () => clock.now();
  const issue = () => createSignedObjectToken({ action: "read", key: "media/u1/a.png", now, secret, ttlSeconds: 60 });

  it("rejects tampered payloads, foreign secrets, and malformed tokens", async () => {
    const token = await issue();
    const [, signature] = token.split(".");
    const forged = base64UrlEncode(JSON.stringify({ action: "read", exp: 9_999_999_999, key: "media/u2/b.png" }));

    await assert.rejects(
      verifySignedObjectToken({ expectedAction: "read", now, secret, token: `${forged}.${signature}` }),
    );
    await assert.rejects(verifySignedObjectToken({ expectedAction: "read", now, secret: "other", token }));
    await assert.rejects(verifySignedObjectToken({ expectedAction: "read", now, secret, token: `${token}.extra` }));
    await assert.rejects(verifySignedObjectToken({ expectedAction: "read", now, secret, token: "" }));
    const flipped = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    await assert.rejects(verifySignedObjectToken({ expectedAction: "read", now, secret, token: flipped }));

    const garbage = base64UrlEncode("not json");
    const garbageSignature = await hmacSha256Base64Url(secret, `edge-r2:${garbage}`);
    await assert.rejects(
      verifySignedObjectToken({ expectedAction: "read", now, secret, token: `${garbage}.${garbageSignature}` }),
      (error: unknown) => error instanceof EdgeError && error.code === "r2_token_malformed",
    );
  });

  it("still accepts tokens issued before edge-r2 used edge-core's signed tokens", async () => {
    const exp = Math.floor(clock.now() / 1000) + 60;
    const payload = base64UrlEncode(JSON.stringify({ action: "read", exp, key: "media/u1/a.png" }));
    const signature = await hmacSha256Base64Url(secret, `edge-r2:${payload}`);
    const claims = await verifySignedObjectToken({
      expectedAction: "read",
      now,
      secret,
      token: `${payload}.${signature}`,
    });
    assert.deepEqual(claims, { action: "read", exp, key: "media/u1/a.png" });
  });

  it("expires exactly at exp and validates issuance parameters", async () => {
    const token = await issue();
    const verifyAt = (ms: number) => verifySignedObjectToken({ expectedAction: "read", now: () => ms, secret, token });
    assert.equal((await verifyAt(clock.now() + 59_999)).key, "media/u1/a.png");
    await assert.rejects(verifyAt(clock.now() + 60_000));

    await assert.rejects(createSignedObjectToken({ action: "read", key: "k", secret, ttlSeconds: 0 }), RangeError);
    await assert.rejects(
      createSignedObjectToken({ action: "read", key: "k", secret, ttlSeconds: Number.NaN }),
      RangeError,
    );
    await assert.rejects(createSignedObjectToken({ action: "read", key: "k", secret: "", ttlSeconds: 60 }));
  });
});

describe("serveProtectedObject", () => {
  it("defaults to no-store and forces attachment for script-capable content types", async () => {
    const bucket = createMockR2Bucket();
    await bucket.put("u/page.html", "<script>alert(1)</script>", { httpMetadata: { contentType: "text/html" } });
    await bucket.put("u/img.png", PNG, { httpMetadata: { contentType: "image/png" } });

    const html = await serveProtectedObject(bucket, "u/page.html");
    assert.equal(html.headers.get("Content-Disposition"), "attachment");
    assert.equal(html.headers.get("Cache-Control"), "private, no-store");
    assert.equal(html.headers.get("X-Content-Type-Options"), "nosniff");

    const image = await serveProtectedObject(bucket, "u/img.png");
    assert.equal(image.headers.get("Content-Disposition"), "inline");

    const missing = await serveProtectedObject(bucket, "u/missing.png");
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("Cache-Control"), "no-store");
  });
});

describe("sweepOrphanObjects", () => {
  it("rejects invalid cleanup settings before listing any objects", async () => {
    const input = {
      bucket: { ...createMockR2Bucket(), list: () => assert.fail("Unexpected list") },
      isReferenced: () => false,
      olderThanMs: 1000,
      prefix: "tmp/",
    };
    for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(sweepOrphanObjects({ ...input, maxDeletes: value }), /maxDeletes/u);
      await assert.rejects(sweepOrphanObjects({ ...input, olderThanMs: value }), /olderThanMs/u);
      await assert.rejects(sweepOrphanObjects({ ...input, now: () => value }), /now/u);
    }
    await assert.rejects(sweepOrphanObjects({ ...input, maxDeletes: 0 }), /maxDeletes/u);
  });

  it("keeps objects with unknown ages and stops at the configured deletion limit", async () => {
    const clock = createTestClock(1_700_000_000_000);
    const bucket = createMockR2Bucket(() => clock.date());
    await bucket.put("tmp/a", "unknown");
    bucket.setUploadedAt("tmp/a", new Date(Number.NaN));
    await bucket.put("tmp/b", "first");
    await bucket.put("tmp/c", "second");
    const result = await sweepOrphanObjects({
      bucket,
      isReferenced: () => false,
      maxDeletes: 1,
      now: () => clock.now(),
      olderThanMs: 0,
      prefix: "tmp/",
    });
    assert.deepEqual(result, { deleted: ["tmp/b"], inspected: 2 });
    assert.ok(await bucket.head("tmp/a"));
    assert.ok(await bucket.head("tmp/c"));
  });

  it("chunks deletes to the R2 1000-key limit", async () => {
    const clock = createTestClock(1_700_000_000_000);
    const bucket = createMockR2Bucket(() => clock.date());
    for (let index = 0; index < 1005; index += 1) {
      await bucket.put(`tmp/${String(index).padStart(4, "0")}`, "x");
    }
    clock.advance(10_000);
    const deleteSizes: number[] = [];
    const result = await sweepOrphanObjects({
      bucket: {
        ...bucket,
        delete: (keys) => {
          deleteSizes.push(Array.isArray(keys) ? keys.length : 1);
          return bucket.delete(keys);
        },
      },
      isReferenced: () => false,
      maxDeletes: 2000,
      now: () => clock.now(),
      olderThanMs: 1000,
      prefix: "tmp/",
    });
    assert.equal(result.deleted.length, 1005);
    assert.deepEqual(deleteSizes, [1000, 5]);
    assert.equal((await bucket.list({ prefix: "tmp/" })).objects.length, 0);
  });
});
