import {
  base64UrlDecodeString,
  base64UrlEncode,
  EdgeError,
  hmacSha256Base64Url,
  timingSafeEqual,
} from "@santi020k/edge-core";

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

export function sniffMimeType(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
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
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return "image/gif";
  }
  if (bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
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

export async function createSignedObjectToken(input: {
  action: "read" | "write";
  key: string;
  now?: () => number;
  secret: string;
  ttlSeconds: number;
}): Promise<string> {
  const nowSeconds = Math.floor((input.now ?? (() => Date.now()))() / 1000);
  const claims: SignedObjectClaims = {
    action: input.action,
    exp: nowSeconds + input.ttlSeconds,
    key: input.key,
  };
  const payload = base64UrlEncode(JSON.stringify(claims));
  const signature = await hmacSha256Base64Url(input.secret, `edge-r2:${payload}`);
  return `${payload}.${signature}`;
}

export async function verifySignedObjectToken(input: {
  expectedAction: "read" | "write";
  now?: () => number;
  secret: string;
  token: string;
}): Promise<SignedObjectClaims> {
  const [payload, signature, extra] = input.token.split(".");
  if (!payload || !signature || extra !== undefined) {
    throw new EdgeError("Malformed signed media token", { code: "r2_token_malformed", status: 401 });
  }
  const expectedSignature = await hmacSha256Base64Url(input.secret, `edge-r2:${payload}`);
  if (!timingSafeEqual(signature, expectedSignature)) {
    throw new EdgeError("Invalid signed media token", { code: "r2_token_invalid", status: 401 });
  }
  const claims = JSON.parse(base64UrlDecodeString(payload)) as Partial<SignedObjectClaims>;
  const nowSeconds = Math.floor((input.now ?? (() => Date.now()))() / 1000);
  if (claims.action !== input.expectedAction || typeof claims.key !== "string" || typeof claims.exp !== "number") {
    throw new EdgeError("Signed media token scope mismatch", { code: "r2_token_scope", status: 403 });
  }
  if (claims.exp <= nowSeconds) {
    throw new EdgeError("Signed media token expired", { code: "r2_token_expired", status: 401 });
  }
  return { action: claims.action, exp: claims.exp, key: claims.key };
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
  const headers = new Headers({
    "Cache-Control": options.cacheControl ?? "private, no-store",
    "Content-Disposition": options.contentDisposition ?? "inline",
    "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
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
  const nowMs = (input.now ?? (() => Date.now()))();
  const maxDeletes = input.maxDeletes ?? 100;
  const deleted: string[] = [];
  let inspected = 0;
  let cursor: string | undefined;

  for (;;) {
    const page = await input.bucket.list({ ...(cursor ? { cursor } : {}), limit: 100, prefix: input.prefix });
    for (const object of page.objects) {
      inspected += 1;
      const ageMs = nowMs - object.uploaded.getTime();
      if (ageMs < input.olderThanMs) {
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

  if (deleted.length > 0) {
    await input.bucket.delete(deleted);
  }
  return { deleted, inspected };
}
