import type { Context, MiddlewareHandler } from "hono";

import type { EdgeLogger } from "./logger.js";

export interface RequestLoggerOptions {
  logger: EdgeLogger;
  now?: () => number;
  /** Return `true` for requests that should not be logged, such as health checks. */
  skip?: (context: Context) => boolean;
}

const MAX_PATH_LENGTH = 512;

function readColo(context: Context): string | undefined {
  const cf = (context.req.raw as Request & { cf?: { colo?: unknown } }).cf;
  return typeof cf?.colo === "string" ? cf.colo : undefined;
}

/**
 * Logs one structured `request` record per request: method, path, status, duration, request ID, `CF-Ray`, and the
 * Cloudflare colo. The query string is never logged, because it often carries tokens and signed URLs, and neither
 * are headers or bodies. Responses with status 500 or above log at `error`, 400 or above at `warn`, the rest at `info`.
 * Register it before `requestIdMiddleware` so the record includes the request ID.
 */
export function requestLogger(options: RequestLoggerOptions): MiddlewareHandler {
  const now = options.now ?? (() => Date.now());

  return async (context, next) => {
    if (options.skip?.(context)) {
      await next();
      return;
    }
    const startedAt = now();
    let failed = false;
    try {
      await next();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const status = failed ? 500 : context.res.status;
      const requestId = context.res.headers.get("X-Request-Id") ?? context.req.header("X-Request-Id");
      const cfRay = context.req.header("CF-Ray");
      const colo = readColo(context);
      const fields = {
        durationMs: Math.max(0, now() - startedAt),
        method: context.req.method,
        path: new URL(context.req.url).pathname.slice(0, MAX_PATH_LENGTH),
        status,
        ...(requestId ? { requestId } : {}),
        ...(cfRay ? { cfRay } : {}),
        ...(colo ? { colo } : {}),
      };
      if (status >= 500) {
        options.logger.error("request", fields);
      } else if (status >= 400) {
        options.logger.warn("request", fields);
      } else {
        options.logger.info("request", fields);
      }
    }
  };
}
