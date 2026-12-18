import { EdgeError } from "@santi020k/edge-core";
import type { Context, MiddlewareHandler } from "hono";

const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** Cloudflare documents a 2048-character maximum for Turnstile response tokens. */
const MAX_TOKEN_LENGTH = 2048;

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

/**
 * Calls the Turnstile verification endpoint. Fails closed: network errors, non-2xx responses, unparsable bodies, and anything other
 * than `success: true` (plus matching hostname/action when expected) return `ok: false`. Never throws for remote
 * failures.
 */
export async function verifyTurnstileToken(input: TurnstileVerifyInput): Promise<TurnstileVerifyResult> {
  const token = input.token.trim();
  if (!token) {
    return { errorCodes: ["missing-input-response"], ok: false };
  }
  if (token.length > MAX_TOKEN_LENGTH) {
    return { errorCodes: ["invalid-input-response"], ok: false };
  }
  if (!input.secretKey) {
    return { errorCodes: ["missing-input-secret"], ok: false };
  }
  const fetcher = input.fetcher ?? globalThis.fetch;
  const body = new URLSearchParams({
    response: token,
    secret: input.secretKey,
    ...(input.remoteIp ? { remoteip: input.remoteIp } : {}),
  });

  let parsed: TurnstileApiResponse;
  try {
    const response = await fetcher(TURNSTILE_VERIFY_URL, {
      body: body.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    if (!response.ok) {
      return { errorCodes: [`http_${response.status}`], ok: false };
    }
    parsed = (await response.json()) as TurnstileApiResponse;
  } catch {
    return { errorCodes: ["verification-unavailable"], ok: false };
  }

  if (!parsed || typeof parsed !== "object") {
    return { errorCodes: ["verification-invalid-response"], ok: false };
  }
  const errorCodes = Array.isArray(parsed["error-codes"])
    ? parsed["error-codes"].filter((code): code is string => typeof code === "string")
    : [];
  if (parsed.success !== true) {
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
    const clientIp = context.req.header("CF-Connecting-IP")?.trim();
    if (!token) {
      throw new EdgeError("Missing human verification token", { code: "turnstile_missing", status: 400 });
    }
    const result = await verifyTurnstileToken({
      ...(options.expectedAction ? { expectedAction: options.expectedAction } : {}),
      ...(options.expectedHostname ? { expectedHostname: options.expectedHostname } : {}),
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      ...(clientIp ? { remoteIp: clientIp } : {}),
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
