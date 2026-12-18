export interface R2HttpMetadataLike {
  cacheControl?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  contentType?: string;
}

export interface R2PutOptionsLike {
  customMetadata?: Record<string, string>;
  httpMetadata?: R2HttpMetadataLike;
}

export interface R2ObjectLike {
  customMetadata?: Record<string, string>;
  etag: string;
  httpMetadata?: R2HttpMetadataLike;
  key: string;
  size: number;
  uploaded: Date;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  arrayBuffer: () => Promise<ArrayBuffer>;
  body: ReadableStream<Uint8Array>;
  text: () => Promise<string>;
}

export interface R2ListResultLike {
  cursor?: string;
  objects: R2ObjectLike[];
  truncated: boolean;
}

export interface R2BucketLike {
  delete: (keys: string | string[]) => Promise<void>;
  get: (key: string) => Promise<R2ObjectBodyLike | null>;
  head: (key: string) => Promise<R2ObjectLike | null>;
  list: (options?: { cursor?: string; limit?: number; prefix?: string }) => Promise<R2ListResultLike>;
  put: (
    key: string,
    value: ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array> | string,
    options?: R2PutOptionsLike,
  ) => Promise<R2ObjectLike>;
}

interface StoredObject {
  bytes: Uint8Array;
  customMetadata: Record<string, string> | undefined;
  etag: string;
  httpMetadata: R2HttpMetadataLike | undefined;
  key: string;
  uploaded: Date;
}

export interface MockR2Bucket extends R2BucketLike {
  setUploadedAt: (key: string, uploaded: Date) => void;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function toBytes(
  value: ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array> | string,
): Promise<Uint8Array> {
  if (typeof value === "string") {
    return encoder.encode(value);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0));
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  const reader = value.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    chunks.push(chunk.value);
    totalLength += chunk.value.byteLength;
  }
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function computeEtag(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes).buffer);
  return Array.from(new Uint8Array(digest).slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function createMockR2Bucket(now: () => Date = () => new Date()): MockR2Bucket {
  const store = new Map<string, StoredObject>();

  const toMetadata = (entry: StoredObject): R2ObjectLike => ({
    ...(entry.customMetadata ? { customMetadata: { ...entry.customMetadata } } : {}),
    etag: entry.etag,
    ...(entry.httpMetadata ? { httpMetadata: { ...entry.httpMetadata } } : {}),
    key: entry.key,
    size: entry.bytes.byteLength,
    uploaded: new Date(entry.uploaded.getTime()),
  });

  return {
    delete: (keys) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) {
        store.delete(key);
      }
      return Promise.resolve();
    },
    get: (key) => {
      const entry = store.get(key);
      if (!entry) return Promise.resolve(null);
      const snapshot = new Uint8Array(entry.bytes);
      return Promise.resolve({
        ...toMetadata(entry),
        arrayBuffer: () => Promise.resolve(snapshot.buffer.slice(0)),
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(snapshot);
            controller.close();
          },
        }),
        text: () => Promise.resolve(decoder.decode(snapshot)),
      });
    },
    head: (key) => {
      const entry = store.get(key);
      return Promise.resolve(entry ? toMetadata(entry) : null);
    },
    list: (options = {}) => {
      const prefix = options.prefix ?? "";
      const limit = options.limit ?? 1000;
      const offset = options.cursor ? Number.parseInt(options.cursor, 10) : 0;
      const matching = Array.from(store.values())
        .filter((entry) => entry.key.startsWith(prefix))
        // R2 lists keys in binary order, not locale order.
        .sort((left, right) => {
          if (left.key === right.key) return 0;
          return left.key < right.key ? -1 : 1;
        });
      const slice = matching.slice(offset, offset + limit);
      const nextOffset = offset + slice.length;
      const truncated = nextOffset < matching.length;
      return Promise.resolve({
        ...(truncated ? { cursor: String(nextOffset) } : {}),
        objects: slice.map(toMetadata),
        truncated,
      });
    },
    put: async (key, value, options = {}) => {
      const bytes = await toBytes(value);
      const entry: StoredObject = {
        bytes,
        customMetadata: options.customMetadata ? { ...options.customMetadata } : undefined,
        etag: await computeEtag(bytes),
        httpMetadata: options.httpMetadata ? { ...options.httpMetadata } : undefined,
        key,
        uploaded: now(),
      };
      store.set(key, entry);
      return toMetadata(entry);
    },
    setUploadedAt: (key, uploaded) => {
      const entry = store.get(key);
      if (entry) {
        entry.uploaded = new Date(uploaded.getTime());
      }
    },
  };
}
