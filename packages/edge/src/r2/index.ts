import { createSignedToken, EdgeError, verifySignedToken } from "../core/index.js";

export interface R2BucketContract {
  delete: (keys: string | string[]) => Promise<void>;
  get: (key: string) => Promise<{
    body: ReadableStream<Uint8Array>;
    etag: string;
    httpMetadata?: { contentType?: string };
    size: number;
  } | null>;
  list: (options?: { cursor?: string; limit?: number; prefix?: string }) => Promise<{
    cursor?: string;
    objects: readonly { key: string; uploaded: Date }[];
    truncated: boolean;
  }>;
}

const SAFE_SEGMENT = /^[a-zA-Z0-9_-]{1,64}$/u;
const SAFE_EXTENSION = /^[a-z0-9]{1,10}$/u;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const GIF87A_SIGNATURE = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] as const;
const GIF89A_SIGNATURE = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] as const;
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;

/** Delete calls are chunked to the R2 per-request key limit. */
const R2_MAX_DELETE_KEYS = 1000;

/** Content types that browsers render without executing script; anything else is served as an attachment. */
const INLINE_SAFE_CONTENT_TYPES = new Set(["application/pdf", "image/gif", "image/jpeg", "image/png", "image/webp"]);

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return bytes.length >= signature.length && signature.every((byte, index) => bytes[index] === byte);
}

/** Detects PNG, JPEG, WebP, GIF, and PDF from leading magic bytes only; returns `null` for anything else. */
export function sniffMimeType(bytes: Uint8Array): string | null {
  if (startsWith(bytes, PNG_SIGNATURE)) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (startsWith(bytes, GIF87A_SIGNATURE) || startsWith(bytes, GIF89A_SIGNATURE)) {
    return "image/gif";
  }
  if (startsWith(bytes, PDF_SIGNATURE)) {
    return "application/pdf";
  }
  return null;
}

export interface ValidateUploadInput {
  allowedMimeTypes: readonly string[];
  bytes: Uint8Array;
  declaredContentType?: string;
  maxBytes: number;
}

export function validateUpload(input: ValidateUploadInput): { byteLength: number; contentType: string } {
  if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1) {
    throw new RangeError("validateUpload maxBytes must be a positive integer");
  }
  if (input.bytes.byteLength === 0) {
    throw new EdgeError("Uploaded file is empty", { code: "r2_empty_upload", status: 400 });
  }
  if (input.bytes.byteLength > input.maxBytes) {
    throw new EdgeError("Uploaded file exceeds size limit", {
      code: "r2_file_too_large",
      details: { maxBytes: input.maxBytes },
      status: 413,
    });
  }
  const detected = sniffMimeType(input.bytes);
  if (!detected || !input.allowedMimeTypes.includes(detected)) {
    throw new EdgeError("Unsupported file signature", { code: "r2_unsupported_type", status: 415 });
  }
  if (input.declaredContentType) {
    const normalizedDeclared = input.declaredContentType.split(";")[0]?.trim().toLowerCase();
    if (normalizedDeclared !== detected) {
      throw new EdgeError("Declared content type does not match file bytes", {
        code: "r2_mime_mismatch",
        status: 415,
      });
    }
  }
  return { byteLength: input.bytes.byteLength, contentType: detected };
}

export function buildScopedObjectKey(input: {
  extension: string;
  id?: string;
  namespace: string;
  ownerId: string;
}): string {
  const extension = input.extension.replace(/^\./u, "").toLowerCase();
  const id = input.id ?? crypto.randomUUID();
  if (!SAFE_SEGMENT.test(input.namespace)) {
    throw new EdgeError("Invalid object namespace", { code: "r2_invalid_key", status: 400 });
  }
  if (!SAFE_SEGMENT.test(input.ownerId)) {
    throw new EdgeError("Invalid object owner identifier", { code: "r2_invalid_key", status: 400 });
  }
  if (!SAFE_SEGMENT.test(id) || !SAFE_EXTENSION.test(extension)) {
    throw new EdgeError("Invalid object identifier or extension", { code: "r2_invalid_key", status: 400 });
  }
  return `${input.namespace}/${input.ownerId}/${id}.${extension}`;
}

export interface SignedObjectClaims {
  action: "read" | "write";
  exp: number;
  key: string;
}

/** The purpose that edge-core's signed tokens bind these tokens to, so no other kind of token passes for one. */
const OBJECT_TOKEN_PURPOSE = "edge-r2";

export async function createSignedObjectToken(input: {
  action: "read" | "write";
  key: string;
  now?: () => number;
  secret: string;
  ttlSeconds: number;
}): Promise<string> {
  if (!Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds < 1) {
    throw new RangeError("Signed object token ttlSeconds must be a positive integer");
  }
  if (!input.key) {
    throw new EdgeError("Signed object token key must not be empty", { code: "r2_invalid_key", status: 400 });
  }
  const token = await createSignedToken({
    claims: { action: input.action, key: input.key },
    ...(input.now ? { now: input.now } : {}),
    purpose: OBJECT_TOKEN_PURPOSE,
    secret: input.secret,
    ttlSeconds: input.ttlSeconds,
  });
  return token;
}

/**
 * Verifies signature, expiry, and action. The returned `key` is the only object the token grants access to; callers
 * must use it (or compare it to the requested key) instead of trusting a key from the request URL.
 */
export async function verifySignedObjectToken(input: {
  expectedAction: "read" | "write";
  now?: () => number;
  secret: string;
  token: string;
}): Promise<SignedObjectClaims> {
  const result = await verifySignedToken({
    ...(input.now ? { now: input.now } : {}),
    purpose: OBJECT_TOKEN_PURPOSE,
    secret: input.secret,
    token: input.token,
  });
  if (!result.valid) {
    if (result.reason === "expired") {
      throw new EdgeError("Signed media token expired", { code: "r2_token_expired", status: 401 });
    }
    if (result.reason === "invalid") {
      throw new EdgeError("Invalid signed media token", { code: "r2_token_invalid", status: 401 });
    }
    throw new EdgeError("Malformed signed media token", { code: "r2_token_malformed", status: 401 });
  }
  const { action, key } = result.claims;
  if (action !== input.expectedAction || typeof key !== "string" || !key) {
    throw new EdgeError("Signed media token scope mismatch", { code: "r2_token_scope", status: 403 });
  }
  return { action: input.expectedAction, exp: result.exp, key };
}

export async function serveProtectedObject(
  bucket: R2BucketContract,
  key: string,
  options: { cacheControl?: string; contentDisposition?: string; ifNoneMatch?: string | null } = {},
): Promise<Response> {
  const object = await bucket.get(key);
  if (!object) {
    return new Response(null, { headers: { "Cache-Control": "no-store" }, status: 404 });
  }
  const etag = `"${object.etag}"`;
  const contentType = object.httpMetadata?.contentType ?? "application/octet-stream";
  const baseType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const headers = new Headers({
    "Cache-Control": options.cacheControl ?? "private, no-store",
    "Content-Disposition":
      options.contentDisposition ?? (INLINE_SAFE_CONTENT_TYPES.has(baseType) ? "inline" : "attachment"),
    "Content-Type": contentType,
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
  });
  if (options.ifNoneMatch && options.ifNoneMatch === etag) {
    return new Response(null, { headers, status: 304 });
  }
  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { headers, status: 200 });
}

export async function sweepOrphanObjects(input: {
  bucket: R2BucketContract;
  isReferenced: (key: string) => Promise<boolean> | boolean;
  maxDeletes?: number;
  now?: () => number;
  olderThanMs: number;
  prefix: string;
}): Promise<{ deleted: string[]; inspected: number }> {
  const maxDeletes = input.maxDeletes ?? 100;
  if (!Number.isSafeInteger(maxDeletes) || maxDeletes < 1) {
    throw new RangeError("sweepOrphanObjects maxDeletes must be a positive integer");
  }
  if (!Number.isSafeInteger(input.olderThanMs) || input.olderThanMs < 0) {
    throw new RangeError("sweepOrphanObjects olderThanMs must be a non-negative integer");
  }
  const nowMs = (input.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new RangeError("sweepOrphanObjects now must return a non-negative integer epoch in milliseconds");
  }
  const deleted: string[] = [];
  let inspected = 0;
  let cursor: string | undefined;

  for (;;) {
    const page = await input.bucket.list({ ...(cursor ? { cursor } : {}), limit: 100, prefix: input.prefix });
    for (const object of page.objects) {
      inspected += 1;
      const ageMs = nowMs - object.uploaded.getTime();
      if (!Number.isFinite(ageMs) || ageMs < input.olderThanMs) {
        continue;
      }
      const referenced = await input.isReferenced(object.key);
      if (!referenced) {
        deleted.push(object.key);
        if (deleted.length >= maxDeletes) {
          break;
        }
      }
    }
    if (deleted.length >= maxDeletes || !page.truncated || !page.cursor) {
      break;
    }
    cursor = page.cursor;
  }

  for (let offset = 0; offset < deleted.length; offset += R2_MAX_DELETE_KEYS) {
    await input.bucket.delete(deleted.slice(offset, offset + R2_MAX_DELETE_KEYS));
  }
  return { deleted, inspected };
}

export interface DeleteOwnerObjectsInput {
  bucket: R2BucketContract;
  /** Most objects deleted by this call, so one invocation stays inside Worker limits. Defaults to 1000. */
  maxDeletes?: number;
  /** Namespaces the owner's objects live under, as passed to {@link buildScopedObjectKey}. */
  namespaces: readonly string[];
  ownerId: string;
}

/**
 * Deletes every object {@link buildScopedObjectKey} created for one owner, for account deletion. It lists exactly
 * `<namespace>/<ownerId>/` for each namespace, and validates both segments first, so an empty or crafted owner ID can
 * never widen the prefix to other owners' objects. Deletes are bounded by `maxDeletes`; while `done` is `false`, call
 * it again, for example from a Queue consumer, until it reports `done`.
 */
export async function deleteOwnerObjects(input: DeleteOwnerObjectsInput): Promise<{ deleted: number; done: boolean }> {
  const maxDeletes = input.maxDeletes ?? R2_MAX_DELETE_KEYS;
  if (!Number.isSafeInteger(maxDeletes) || maxDeletes < 1) {
    throw new RangeError("deleteOwnerObjects maxDeletes must be a positive integer");
  }
  if (!SAFE_SEGMENT.test(input.ownerId)) {
    throw new EdgeError("Invalid object owner identifier", { code: "r2_invalid_key", status: 400 });
  }
  if (input.namespaces.length === 0 || !input.namespaces.every((namespace) => SAFE_SEGMENT.test(namespace))) {
    throw new EdgeError("Invalid object namespace", { code: "r2_invalid_key", status: 400 });
  }

  let deleted = 0;
  for (const namespace of new Set(input.namespaces)) {
    const prefix = `${namespace}/${input.ownerId}/`;
    for (;;) {
      const page = await input.bucket.list({ limit: Math.min(R2_MAX_DELETE_KEYS, maxDeletes - deleted), prefix });
      const keys = page.objects.map((object) => object.key).filter((key) => key.startsWith(prefix));
      if (keys.length > 0) {
        await input.bucket.delete(keys);
        deleted += keys.length;
      }
      if (deleted >= maxDeletes) {
        // Deleted keys leave the listing, so a fresh list without a cursor tells whether anything remains.
        const remaining = await hasOwnerObjects(input.bucket, input.namespaces, input.ownerId);
        return { deleted, done: !remaining };
      }
      if (!page.truncated || keys.length === 0) {
        break;
      }
    }
  }
  return { deleted, done: true };
}

async function hasOwnerObjects(
  bucket: R2BucketContract,
  namespaces: readonly string[],
  ownerId: string,
): Promise<boolean> {
  for (const namespace of new Set(namespaces)) {
    const page = await bucket.list({ limit: 1, prefix: `${namespace}/${ownerId}/` });
    if (page.objects.length > 0) {
      return true;
    }
  }
  return false;
}
