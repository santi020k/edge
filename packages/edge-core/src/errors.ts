import type { Context, ErrorHandler, NotFoundHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export interface EdgeErrorOptions {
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
    super(message);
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

export function createErrorHandler(options: ErrorHandlerOptions = {}): ErrorHandler {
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
        options.onError?.(error, context, requestId);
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

    options.onError?.(error, context, requestId);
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
