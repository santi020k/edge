import type { FetchMockHandler, RecordedRequest } from "./http.js";

const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const RESEND_EMAILS_URL = "https://api.resend.com/emails";

function notFound(request: RecordedRequest): Response {
  return Response.json({ error: `No mock for ${request.method} ${request.url}` }, { status: 404 });
}

export interface MockTurnstileOptions {
  action?: string;
  errorCodes?: readonly string[];
  hostname?: string;
  /** Defaults to `true`. */
  success?: boolean;
}

/**
 * Fetch handler that answers Turnstile `siteverify` calls. It returns 404 for every other URL, so a test fails loudly
 * if code calls an unexpected endpoint.
 */
export function mockTurnstileSiteverify(options: MockTurnstileOptions = {}): FetchMockHandler {
  return (request) => {
    if (request.method !== "POST" || request.url !== TURNSTILE_SITEVERIFY_URL) {
      return notFound(request);
    }
    const success = options.success ?? true;
    return Response.json({
      ...(options.action ? { action: options.action } : {}),
      "error-codes": [...(options.errorCodes ?? (success ? [] : ["invalid-input-response"]))],
      ...(options.hostname ? { hostname: options.hostname } : {}),
      success,
    });
  };
}

export interface MockResendEmails {
  handler: FetchMockHandler;
  /** JSON bodies of the accepted send requests, in order. */
  sent: readonly Record<string, unknown>[];
}

/**
 * Fetch handler that accepts Resend `POST /emails` calls with a bearer key and answers with a sequential `id`
 * (`email_1`, `email_2`, …). Pass `failWith` to answer every send with that HTTP status instead.
 */
export function mockResendEmails(options: { failWith?: number } = {}): MockResendEmails {
  const sent: Record<string, unknown>[] = [];
  return {
    handler: (request) => {
      if (request.method !== "POST" || request.url !== RESEND_EMAILS_URL) {
        return notFound(request);
      }
      if (!request.headers.authorization?.startsWith("Bearer ")) {
        return Response.json({ message: "Missing API key", name: "missing_api_key" }, { status: 401 });
      }
      if (options.failWith !== undefined) {
        return Response.json({ message: "Mocked failure", name: "application_error" }, { status: options.failWith });
      }
      sent.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
      return Response.json({ id: `email_${sent.length}` });
    },
    sent,
  };
}

export interface Es256TestSigner {
  /** Public half of the generated P-256 key, for verifiers that accept a trusted key. */
  publicKey: CryptoKey;
  /** Signs `payload` as a compact JWS with `alg: "ES256"` plus any extra header fields. */
  sign: (payload: unknown, header?: Record<string, unknown>) => Promise<string>;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

/**
 * Generates a P-256 key pair and signs compact ES256 JWS with it, such as StoreKit-shaped payloads for verifiers given
 * the matching `publicKey` (`trustedPublicKey` in `@santi020k/edge-apple`).
 */
export async function createEs256TestSigner(): Promise<Es256TestSigner> {
  const keyPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const encoder = new TextEncoder();
  return {
    publicKey: keyPair.publicKey,
    sign: async (payload, header = {}) => {
      const encodedHeader = toBase64Url(encoder.encode(JSON.stringify({ ...header, alg: "ES256" })));
      const encodedPayload = toBase64Url(encoder.encode(JSON.stringify(payload)));
      const signingInput = `${encodedHeader}.${encodedPayload}`;
      const signature = await crypto.subtle.sign(
        { hash: "SHA-256", name: "ECDSA" },
        keyPair.privateKey,
        encoder.encode(signingInput),
      );
      return `${signingInput}.${toBase64Url(new Uint8Array(signature))}`;
    },
  };
}
