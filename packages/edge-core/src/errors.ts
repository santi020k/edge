import type { Context, ErrorHandler, NotFoundHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export interface EdgeErrorOptions {
  /** Underlying error for server-side diagnostics. Never serialized into error envelopes. */
  cause?: unknown;
  code: string;
  details?: Record<string, unknown>;
  expose?: boolean;
  headers?: Record<string, string>;
  status?: ContentfulStatusCode;
}

export class EdgeError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  readonly expose: boolean;
  readonly headers: Record<string, string> | undefined;
  readonly status: ContentfulStatusCode;

  constructor(message: string, options: EdgeErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "EdgeError";
    this.code = options.code;
    this.status = options.status ?? 400;
    this.expose = options.expose ?? this.status < 500;
    this.details = options.details;
    this.headers = options.headers;
  }
}

export interface ErrorEnvelope {
  error: {
    code: string;
    details?: Record<string, unknown>;
    message: string;
    requestId: string;
  };
}

export function resolveRequestId(context: Context): string {
  const fromHeader = context.res.headers.get("X-Request-Id") ?? context.req.header("X-Request-Id");
  if (fromHeader && /^[\w.:-]{6,128}$/u.test(fromHeader)) {
    return fromHeader;
  }
  return crypto.randomUUID();
}

export interface ErrorHandlerOptions {
  onError?: (error: unknown, context: Context, requestId: string) => void;
}

const HTTP_EXCEPTION_SKIPPED_HEADERS = new Set(["content-length", "content-type"]);

export function createErrorHandler(options: ErrorHandlerOptions = {}): ErrorHandler {
  const report = (error: unknown, context: Context, requestId: string) => {
    try {
      options.onError?.(error, context, requestId);
    } catch {
      // A failing reporter must never replace the safe envelope with an unhandled exception.
    }
  };

  return (error, context) => {
    const requestId = resolveRequestId(context);
    context.header("X-Request-Id", requestId);
    context.header("Cache-Control", "no-store");

    if (error instanceof EdgeError) {
      if (error.headers) {
        for (const [headerName, headerValue] of Object.entries(error.headers)) {
          context.header(headerName, headerValue);
        }
      }
      if (error.status >= 500) {
        report(error, context, requestId);
      }
      const payload: ErrorEnvelope = {
        error: {
          code: error.code,
          ...(error.expose && error.details ? { details: error.details } : {}),
          message: error.expose ? error.message : "Internal server error",
          requestId,
        },
      };
      return context.json(payload, error.status);
    }

    // Hono middleware (bodyLimit, basicAuth, csrf, ...) signals client errors with HTTPException.
    if (error instanceof HTTPException && error.status < 500) {
      if (error.res) {
        error.res.headers.forEach((headerValue, headerName) => {
          if (!HTTP_EXCEPTION_SKIPPED_HEADERS.has(headerName.toLowerCase())) {
            context.header(headerName, headerValue);
          }
        });
      }
      const payload: ErrorEnvelope = {
        error: {
          code: `http_${error.status}`,
          message: error.message || "Request failed",
          requestId,
        },
      };
      return context.json(payload, error.status);
    }

    report(error, context, requestId);
    const payload: ErrorEnvelope = {
      error: {
        code: "internal_error",
        message: "Internal server error",
        requestId,
      },
    };
    return context.json(payload, 500);
  };
}

export function createNotFoundHandler(): NotFoundHandler {
  return (context) => {
    const requestId = resolveRequestId(context);
    context.header("X-Request-Id", requestId);
    context.header("Cache-Control", "no-store");
    const payload: ErrorEnvelope = {
      error: {
        code: "not_found",
        message: "Resource not found",
        requestId,
      },
    };
    return context.json(payload, 404);
  };
}
