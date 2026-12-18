import type { MiddlewareHandler } from "hono";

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
