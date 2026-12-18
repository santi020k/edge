import type { MiddlewareHandler } from "hono";
import { EdgeError } from "./errors.js";

export interface SecurityHeadersOptions {
  contentSecurityPolicy?: string;
  frameOptions?: "DENY" | "SAMEORIGIN";
  hstsMaxAgeSeconds?: number;
  permissionsPolicy?: string;
  referrerPolicy?: string;
}

export function requestIdMiddleware(): MiddlewareHandler {
  return async (context, next) => {
    const incoming = context.req.header("X-Request-Id");
    const requestId = incoming && /^[\w.:-]{6,128}$/u.test(incoming) ? incoming : crypto.randomUUID();
    context.header("X-Request-Id", requestId);
    await next();
  };
}

export function securityHeaders(options: SecurityHeadersOptions = {}): MiddlewareHandler {
  const frameOptions = options.frameOptions ?? "DENY";
  const referrerPolicy = options.referrerPolicy ?? "strict-origin-when-cross-origin";
  const permissionsPolicy = options.permissionsPolicy ?? "camera=(), geolocation=(), microphone=()";
  const hstsMaxAge = options.hstsMaxAgeSeconds ?? 31_536_000;

  return async (context, next) => {
    await next();
    context.header("X-Content-Type-Options", "nosniff");
    context.header("X-Frame-Options", frameOptions);
    context.header("Referrer-Policy", referrerPolicy);
    context.header("Permissions-Policy", permissionsPolicy);
    if (options.contentSecurityPolicy) {
      context.header("Content-Security-Policy", options.contentSecurityPolicy);
    }
    const url = new URL(context.req.url);
    if (url.protocol === "https:") {
      context.header("Strict-Transport-Security", `max-age=${hstsMaxAge}; includeSubDomains`);
    }
  };
}

export interface StrictCorsOptions {
  allowHeaders?: readonly string[];
  allowMethods?: readonly string[];
  allowedOrigins: readonly string[];
  credentials?: boolean;
  exposeHeaders?: readonly string[];
  maxAgeSeconds?: number;
}

export function strictCors(options: StrictCorsOptions): MiddlewareHandler {
  const allowedSet = new Set(options.allowedOrigins.map((origin) => origin.trim().replace(/\/$/u, "").toLowerCase()));
  if (options.credentials && allowedSet.has("*")) {
    throw new Error("strictCors refuses wildcard origins when credentials are enabled");
  }
  const allowMethods = (options.allowMethods ?? ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]).join(", ");
  const allowHeaders = (options.allowHeaders ?? ["Authorization", "Content-Type", "X-Request-Id"]).join(", ");
  const exposeHeaders = (options.exposeHeaders ?? ["X-Request-Id", "RateLimit-Remaining", "Retry-After"]).join(", ");
  const maxAge = String(options.maxAgeSeconds ?? 600);

  return async (context, next) => {
    const origin = context.req.header("Origin");
    const normalizedOrigin = origin?.replace(/\/$/u, "");
    const permitted =
      normalizedOrigin !== undefined &&
      (allowedSet.has(normalizedOrigin.toLowerCase()) || (!options.credentials && allowedSet.has("*")));

    if (context.req.method === "OPTIONS") {
      context.header("Vary", "Origin", { append: true });
      if (!permitted || !normalizedOrigin) {
        return context.body(null, 403);
      }
      context.header("Access-Control-Allow-Origin", normalizedOrigin);
      context.header("Access-Control-Allow-Methods", allowMethods);
      context.header("Access-Control-Allow-Headers", allowHeaders);
      context.header("Access-Control-Max-Age", maxAge);
      if (options.credentials) {
        context.header("Access-Control-Allow-Credentials", "true");
      }
      return context.body(null, 204);
    }

    await next();

    // Responses differ by Origin whether or not it is allowed, so shared caches must always key on it.
    context.header("Vary", "Origin", { append: true });
    if (permitted && normalizedOrigin) {
      context.header("Access-Control-Allow-Origin", normalizedOrigin);
      context.header("Access-Control-Expose-Headers", exposeHeaders);
      if (options.credentials) {
        context.header("Access-Control-Allow-Credentials", "true");
      }
    }
  };
}

export interface BlockCrossOriginWritesOptions {
  /**
   * Requests without an `Origin` header pass when `true`. Browsers send `Origin` with every write, so only native
   * apps, server-to-server calls, and tools such as curl omit it. Leave it `false` when the API authenticates with
   * cookies; turn it on for APIs that native clients call with bearer tokens, which cross-site pages cannot send.
   */
  allowMissingOrigin?: boolean;
  /** Origins that may write besides the API's own, such as `https://app.example.com`. Wildcards are refused. */
  allowedOrigins?: readonly string[];
  /**
   * Media types a write may declare. Defaults to `application/json`, which cross-site forms cannot send without a
   * CORS preflight. Writes without a body, such as most `DELETE` requests, need none. Set `false` to skip the check,
   * for example on an upload route that accepts images.
   */
  contentTypes?: readonly string[] | false;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/$/u, "").toLowerCase();
}

/**
 * Refuses writes (every method except GET, HEAD, and OPTIONS) from origins that are not allowed: 403
 * `cross_origin_request`, or 403 `origin_required` when `Origin` is missing. It also requires a JSON body by default
 * (415 `unsupported_media_type`). `strictCors` only tells browsers what they may read; this stops cross-site writes
 * (CSRF) that browsers send without asking. Errors are `EdgeError`s, so register `createErrorHandler`.
 */
export function blockCrossOriginWrites(options: BlockCrossOriginWritesOptions = {}): MiddlewareHandler {
  const allowed = new Set((options.allowedOrigins ?? []).map(normalizeOrigin));
  if (allowed.has("*") || allowed.has("null")) {
    throw new Error("blockCrossOriginWrites refuses wildcard and null origins");
  }
  const contentTypes =
    options.contentTypes === false
      ? undefined
      : new Set((options.contentTypes ?? ["application/json"]).map((type) => type.toLowerCase()));
  const unsupportedMessage =
    options.contentTypes === undefined ? "Send the request body as JSON" : "This Content-Type is not accepted here";

  return async (context, next) => {
    if (SAFE_METHODS.has(context.req.method)) {
      await next();
      return;
    }
    const origin = context.req.header("Origin");
    if (origin === undefined) {
      // A browser that leaves out Origin still says where a request came from in Sec-Fetch-Site.
      const fetchSite = context.req.header("Sec-Fetch-Site");
      if (fetchSite !== undefined && fetchSite !== "same-origin") {
        throw new EdgeError("Cross-origin writes are not allowed", { code: "cross_origin_request", status: 403 });
      }
      if (!options.allowMissingOrigin) {
        throw new EdgeError("Requests that change data must send an Origin header", {
          code: "origin_required",
          status: 403,
        });
      }
    } else {
      const normalized = normalizeOrigin(origin);
      if (normalized !== new URL(context.req.url).origin.toLowerCase() && !allowed.has(normalized)) {
        throw new EdgeError("Cross-origin writes are not allowed", { code: "cross_origin_request", status: 403 });
      }
    }
    if (contentTypes) {
      const declared = context.req.header("Content-Type");
      const hasBody = context.req.raw.body !== null && context.req.header("Content-Length") !== "0";
      if (declared !== undefined || hasBody) {
        const mediaType = declared?.split(";")[0]?.trim().toLowerCase();
        if (!mediaType || !contentTypes.has(mediaType)) {
          throw new EdgeError(unsupportedMessage, { code: "unsupported_media_type", status: 415 });
        }
      }
    }
    await next();
  };
}
