import { EdgeError, parseRetryAfterMs } from "../core/index.js";
import type { PushOutcome } from "./retry.js";

/** OAuth 2.0 scope required for Firebase Cloud Messaging HTTP v1 (`createGoogleServiceAccountTokenSource`). */
export const FCM_MESSAGING_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/iu;
const SAFE_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/u;
const FCM_ERROR_DETAIL_TYPE = "type.googleapis.com/google.firebase.fcm.v1.FcmError";
const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Structural token source contract. Pass the result of `createGoogleServiceAccountTokenSource` from
 * `@santi020k/edge/billing` (with `scopes: [FCM_MESSAGING_SCOPE]`) directly with zero adapter code.
 */
export interface FcmTokenSource {
  /** Drops a cached access token after a 401 response so the next request fetches a fresh one. */
  forget?: (accessToken: string) => void;
  getAccessToken: () => Promise<string>;
}

export interface FcmNotificationContent {
  body?: string;
  image?: string;
  title?: string;
}

export interface FcmMessage {
  android?: Record<string, unknown>;
  apns?: Record<string, unknown>;
  /** Topic expression target (mutually exclusive with `token` and `topic`). */
  condition?: string;
  /** String key-value data payload delivered to the app. */
  data?: Readonly<Record<string, string>>;
  fcmOptions?: { analyticsLabel?: string };
  notification?: FcmNotificationContent;
  /** Device registration token target (mutually exclusive with `topic` and `condition`). */
  token?: string;
  /** Topic name target (mutually exclusive with `token` and `condition`). */
  topic?: string;
  webpush?: Record<string, unknown>;
}

export interface SendFcmNotificationInput {
  fetcher?: typeof globalThis.fetch;
  message: FcmMessage;
  now?: () => number;
  /** Firebase / GCP project ID. */
  projectId: string;
  /** Per-attempt timeout in milliseconds. Defaults to 10000 ms. */
  timeoutMs?: number;
  tokenSource: FcmTokenSource;
  /** Passes `validate_only: true` so FCM validates the message without delivering it. */
  validateOnly?: boolean;
}

export interface FcmClientOptions {
  fetcher?: typeof globalThis.fetch;
  now?: () => number;
  projectId: string;
  timeoutMs?: number;
  tokenSource: FcmTokenSource;
}

export interface FcmClient {
  send: (message: FcmMessage, options?: { validateOnly?: boolean }) => Promise<PushOutcome>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateProjectId(projectId: string): string {
  const trimmed = typeof projectId === "string" ? projectId.trim() : "";
  if (!PROJECT_ID_PATTERN.test(trimmed)) {
    throw new EdgeError("Invalid Firebase projectId", { code: "fcm_invalid_project_id", status: 400 });
  }
  return trimmed;
}

function validateMessage(message: FcmMessage): void {
  const targets = [message.token, message.topic, message.condition].filter(
    (entry) => typeof entry === "string" && entry.trim().length > 0,
  );
  if (targets.length !== 1) {
    throw new EdgeError("FCM message must set exactly one of token, topic, or condition", {
      code: "fcm_invalid_message",
      status: 400,
    });
  }
}

function serializeMessage(message: FcmMessage): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (message.token !== undefined) body.token = message.token;
  if (message.topic !== undefined) body.topic = message.topic;
  if (message.condition !== undefined) body.condition = message.condition;
  if (message.data !== undefined) body.data = message.data;
  if (message.notification !== undefined) body.notification = message.notification;
  if (message.android !== undefined) body.android = message.android;
  if (message.apns !== undefined) body.apns = message.apns;
  if (message.webpush !== undefined) body.webpush = message.webpush;
  if (message.fcmOptions !== undefined) {
    body.fcm_options = {
      ...(message.fcmOptions.analyticsLabel === undefined
        ? {}
        : { analytics_label: message.fcmOptions.analyticsLabel }),
    };
  }
  return body;
}

function parseFcmErrorReason(body: unknown): { errorCode?: string; statusText?: string } {
  if (!isRecord(body) || !isRecord(body.error)) {
    return {};
  }
  const errorObj = body.error;
  const statusText =
    typeof errorObj.status === "string" && SAFE_ERROR_CODE_PATTERN.test(errorObj.status) ? errorObj.status : undefined;
  let errorCode: string | undefined;
  if (Array.isArray(errorObj.details)) {
    for (const detail of errorObj.details) {
      if (
        isRecord(detail) &&
        detail["@type"] === FCM_ERROR_DETAIL_TYPE &&
        typeof detail.errorCode === "string" &&
        SAFE_ERROR_CODE_PATTERN.test(detail.errorCode)
      ) {
        errorCode = detail.errorCode;
        break;
      }
    }
  }
  return {
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(statusText === undefined ? {} : { statusText }),
  };
}

function isTimeoutError(error: unknown, timeoutSignal: AbortSignal): boolean {
  if (timeoutSignal.aborted) {
    return true;
  }
  return (error instanceof Error || error instanceof DOMException) && error.name === "TimeoutError";
}

/**
 * Sends one push message through Firebase Cloud Messaging HTTP v1 and classifies the outcome for `decidePushRetry`.
 *
 * - On `401`, calls `tokenSource.forget(token)` (when provided) and retries once with a fresh OAuth access token.
 * - Only the FCM error code `UNREGISTERED` produces `invalid_token`; a bare `404 NOT_FOUND` and misconfigurations
 *   such as `SENDER_ID_MISMATCH` or `THIRD_PARTY_AUTH_ERROR` are reported as `rejected` so a bad deploy never deletes
 *   valid device tokens.
 * - Uses `redirect: "manual"` and bounded timeouts so OAuth bearer tokens never follow redirects.
 */
export async function sendFcmNotification(input: SendFcmNotificationInput): Promise<PushOutcome> {
  const projectId = validateProjectId(input.projectId);
  validateMessage(input.message);
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError("FCM timeoutMs must be a positive integer");
  }

  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
  const payload = JSON.stringify({
    message: serializeMessage(input.message),
    ...(input.validateOnly ? { validate_only: true } : {}),
  });
  const fetcher: typeof globalThis.fetch = input.fetcher ?? ((url, init) => globalThis.fetch(url, init));
  const now = input.now ?? (() => Date.now());

  const execute = async (allowTokenRefresh: boolean): Promise<PushOutcome> => {
    const accessToken = await input.tokenSource.getAccessToken();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetcher(endpoint, {
        body: payload,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        method: "POST",
        redirect: "manual",
        signal: timeoutSignal,
      });
    } catch (error) {
      return {
        reason: isTimeoutError(error, timeoutSignal) ? "timeout" : "network_error",
        status: "retryable",
        statusCode: 0,
      };
    }

    if (response.status === 401 && allowTokenRefresh && input.tokenSource.forget) {
      await response.body?.cancel().catch(() => undefined);
      input.tokenSource.forget(accessToken);
      return execute(false);
    }

    const retryAfterMs = parseRetryAfterMs(response.headers.get("Retry-After"), now());
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      return { reason: "redirect_blocked", status: "rejected", statusCode: response.status };
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }

    if (response.status >= 200 && response.status < 300) {
      const name = isRecord(body) && typeof body.name === "string" ? body.name : undefined;
      return { ...(name ? { messageId: name } : {}), status: "delivered", statusCode: response.status };
    }

    const { errorCode, statusText } = parseFcmErrorReason(body);
    const reason = errorCode ?? statusText ?? "UNKNOWN";

    // Only FCM's own UNREGISTERED proves the token dead. A bare 404 NOT_FOUND can come from a wrong project or path,
    // and treating it as a dead token would delete every token sent to.
    if (errorCode === "UNREGISTERED") {
      return { reason: errorCode, status: "invalid_token", statusCode: response.status };
    }
    if (response.status === 429 || errorCode === "QUOTA_EXCEEDED") {
      return {
        reason: errorCode ?? "QUOTA_EXCEEDED",
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        status: "rate_limited",
        statusCode: response.status,
      };
    }
    if (response.status >= 500 || errorCode === "UNAVAILABLE" || errorCode === "INTERNAL") {
      return {
        reason,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        status: "retryable",
        statusCode: response.status,
      };
    }
    return { reason, status: "rejected", statusCode: response.status };
  };

  const outcome = await execute(true);
  return outcome;
}

/** Convenience wrapper that binds `projectId`, `tokenSource`, and defaults into a reusable isolate FCM client. */
export function createFcmClient(options: FcmClientOptions): FcmClient {
  const projectId = validateProjectId(options.projectId);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError("FCM timeoutMs must be a positive integer");
  }
  return {
    send: (message, sendOptions = {}) =>
      sendFcmNotification({
        ...(options.fetcher ? { fetcher: options.fetcher } : {}),
        message,
        ...(options.now ? { now: options.now } : {}),
        projectId,
        timeoutMs,
        tokenSource: options.tokenSource,
        ...(sendOptions.validateOnly === undefined ? {} : { validateOnly: sendOptions.validateOnly }),
      }),
  };
}
