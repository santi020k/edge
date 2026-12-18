import { EdgeError } from "@santi020k/edge-core";
import type { Context, MiddlewareHandler } from "hono";
import { extractClientIp } from "./rate-limit.js";

const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export interface TurnstileVerifyInput {
  expectedAction?: string;
  expectedHostname?: string;
  fetcher?: typeof globalThis.fetch;
  remoteIp?: string;
  secretKey: string;
  token: string;
}

export interface TurnstileVerifyResult {
  action?: string;
  errorCodes: string[];
  hostname?: string;
  ok: boolean;
}

interface TurnstileApiResponse {
  action?: string;
  "error-codes"?: string[];
  hostname?: string;
  success?: boolean;
}

export async function verifyTurnstileToken(input: TurnstileVerifyInput): Promise<TurnstileVerifyResult> {
  if (!input.token.trim()) {
    return { errorCodes: ["missing-input-response"], ok: false };
  }
  const fetcher = input.fetcher ?? globalThis.fetch;
  const body = new URLSearchParams({
    response: input.token.trim(),
    secret: input.secretKey,
    ...(input.remoteIp ? { remoteip: input.remoteIp } : {}),
  });

  const response = await fetcher(TURNSTILE_VERIFY_URL, {
    body: body.toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });

  if (!response.ok) {
    return { errorCodes: [`http_${response.status}`], ok: false };
  }

  const parsed = (await response.json()) as TurnstileApiResponse;
  const errorCodes = Array.isArray(parsed["error-codes"]) ? parsed["error-codes"] : [];
  if (!parsed.success) {
    return { errorCodes, ok: false };
  }
  if (input.expectedHostname && parsed.hostname !== input.expectedHostname) {
    return {
      ...(parsed.action ? { action: parsed.action } : {}),
      errorCodes: ["hostname-mismatch"],
      ...(parsed.hostname ? { hostname: parsed.hostname } : {}),
      ok: false,
    };
  }
  if (input.expectedAction && parsed.action !== input.expectedAction) {
    return {
      ...(parsed.action ? { action: parsed.action } : {}),
      errorCodes: ["action-mismatch"],
      ...(parsed.hostname ? { hostname: parsed.hostname } : {}),
      ok: false,
    };
  }

  return {
    ...(parsed.action ? { action: parsed.action } : {}),
    errorCodes: [],
    ...(parsed.hostname ? { hostname: parsed.hostname } : {}),
    ok: true,
  };
}

export interface TurnstileMiddlewareOptions {
  expectedAction?: string;
  expectedHostname?: string;
  extractToken?: (context: Context) => Promise<string | null> | string | null;
  fetcher?: typeof globalThis.fetch;
  secretKey: string;
}

export function createTurnstileMiddleware(options: TurnstileMiddlewareOptions): MiddlewareHandler {
  const extractToken =
    options.extractToken ?? ((context: Context) => context.req.header("CF-Turnstile-Response") ?? null);

  return async (context, next) => {
    const token = await extractToken(context);
    if (!token) {
      throw new EdgeError("Missing human verification token", { code: "turnstile_missing", status: 400 });
    }
    const result = await verifyTurnstileToken({
      ...(options.expectedAction ? { expectedAction: options.expectedAction } : {}),
      ...(options.expectedHostname ? { expectedHostname: options.expectedHostname } : {}),
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      remoteIp: extractClientIp(context),
      secretKey: options.secretKey,
      token,
    });
    if (!result.ok) {
      throw new EdgeError("Human verification failed", {
        code: "turnstile_failed",
        details: { errorCodes: result.errorCodes },
        status: 403,
      });
    }
    await next();
  };
}
