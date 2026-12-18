import { EdgeError } from "@santi020k/edge-core";
import { importEs256PrivateKey, signEs256Jwt } from "./jwt.js";

export interface ApnsTokenGeneratorOptions {
  keyId: string;
  now?: () => number;
  privateKeyPem: string;
  teamId: string;
  ttlSeconds?: number;
}

export interface ApnsTokenGenerator {
  getToken: () => Promise<string>;
}

/**
 * APNs rejects provider tokens older than one hour and answers `TooManyProviderTokenUpdates` when tokens are
 * refreshed more often than every 20 minutes, so the cache lifetime is clamped to [1200, 3000] seconds.
 */
const APNS_MIN_TOKEN_TTL_SECONDS = 1200;
const APNS_MAX_TOKEN_TTL_SECONDS = 3000;

export function createApnsTokenGenerator(options: ApnsTokenGeneratorOptions): ApnsTokenGenerator {
  const ttlSeconds = Math.min(
    APNS_MAX_TOKEN_TTL_SECONDS,
    Math.max(APNS_MIN_TOKEN_TTL_SECONDS, options.ttlSeconds ?? 2700),
  );
  const now = options.now ?? (() => Date.now());
  let cachedKey: CryptoKey | undefined;
  let cachedToken: { expiresAtSec: number; jwt: string } | undefined;

  return {
    getToken: async () => {
      const nowSeconds = Math.floor(now() / 1000);
      if (cachedToken && cachedToken.expiresAtSec > nowSeconds) {
        return cachedToken.jwt;
      }
      cachedKey ??= await importEs256PrivateKey(options.privateKeyPem, "privateKeyPem");
      const jwt = await signEs256Jwt(
        cachedKey,
        { alg: "ES256", kid: options.keyId },
        { iat: nowSeconds, iss: options.teamId },
      );
      cachedToken = { expiresAtSec: nowSeconds + ttlSeconds, jwt };
      return jwt;
    },
  };
}

export type ApnsOutcome =
  | { apnsId?: string; status: "delivered" }
  | { reason: string; status: "invalid_token" | "rate_limited" | "rejected" | "retryable"; statusCode: number };

export interface SendApnsNotificationInput {
  collapseId?: string;
  deviceToken: string;
  expirationEpochSeconds?: number;
  fetcher?: typeof globalThis.fetch;
  payload: Record<string, unknown>;
  priority?: 5 | 10;
  pushType?: "alert" | "background" | "liveactivity";
  sandbox?: boolean;
  token: string;
  topic: string;
}

/**
 * Only `Unregistered` (410) tells you to stop sending to a token. `BadDeviceToken` and `DeviceTokenNotForTopic` are
 * also what every token gets when `sandbox` or `topic` is wrong, so treating them as dead tokens would let one
 * misconfiguration delete them all; they are reported as `rejected` instead.
 */
const INVALID_TOKEN_REASONS = new Set(["Unregistered"]);

export async function sendApnsNotification(input: SendApnsNotificationInput): Promise<ApnsOutcome> {
  if (!/^[\da-f]{32,256}$/iu.test(input.deviceToken)) {
    throw new EdgeError("Invalid APNs device token format", { code: "apns_invalid_device_token", status: 400 });
  }
  const host = input.sandbox ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
  const fetcher = input.fetcher ?? globalThis.fetch;
  const pushType = input.pushType ?? "alert";
  // APNs requires priority 5 for background pushes; 10 is rejected.
  const priority = input.priority ?? (pushType === "background" ? 5 : 10);
  const headers: Record<string, string> = {
    Authorization: `bearer ${input.token}`,
    "Content-Type": "application/json",
    "apns-priority": String(priority),
    "apns-push-type": pushType,
    "apns-topic": input.topic,
  };
  if (input.collapseId) {
    headers["apns-collapse-id"] = input.collapseId;
  }
  if (input.expirationEpochSeconds !== undefined) {
    headers["apns-expiration"] = String(input.expirationEpochSeconds);
  }

  const response = await fetcher(`${host}/3/device/${input.deviceToken}`, {
    body: JSON.stringify(input.payload),
    headers,
    method: "POST",
  });

  if (response.status === 200) {
    const apnsId = response.headers.get("apns-id") ?? undefined;
    return { ...(apnsId ? { apnsId } : {}), status: "delivered" };
  }

  let reason = "Unknown";
  try {
    const errorBody = (await response.json()) as { reason?: string };
    if (errorBody.reason) reason = errorBody.reason;
  } catch {
    // Keep default reason when APNs returns an empty body.
  }

  if (response.status === 410 || INVALID_TOKEN_REASONS.has(reason)) {
    return { reason, status: "invalid_token", statusCode: response.status };
  }
  if (response.status === 429) {
    return { reason, status: "rate_limited", statusCode: response.status };
  }
  if (response.status >= 500) {
    return { reason, status: "retryable", statusCode: response.status };
  }
  return { reason, status: "rejected", statusCode: response.status };
}

export interface ApnsRetryOptions {
  /** Attempts made so far, including the one that produced the outcome (Cloudflare Queues' `message.attempts`). */
  attempt: number;
  /** Delay before the first retry; it doubles on every later attempt. Defaults to 1000 ms. */
  baseDelayMs?: number;
  /** Attempts allowed in total before giving up. Defaults to 5. */
  maxAttempts?: number;
  /** Upper bound for any delay. Defaults to 300000 ms (5 minutes). */
  maxDelayMs?: number;
}

export type ApnsRetryDecision =
  /** `done`: delivered. `drop_device_token`: delete the token. `give_up`: do not resend this notification. */
  | { action: "done" | "drop_device_token" | "give_up" }
  /** `retry`: APNs failed (5xx). `back_off`: APNs throttled you (429), so also slow down. Resend after `delayMs`. */
  | { action: "back_off" | "retry"; delayMs: number };

/**
 * Turns a `sendApnsNotification` outcome into the next step: stop, drop the device token, resend after an exponential
 * delay, or give up. Only `rate_limited` and `retryable` outcomes are retried; other rejections (bad topic, payload or
 * provider token) fail the same way every time.
 */
export function decideApnsRetry(outcome: ApnsOutcome, options: ApnsRetryOptions): ApnsRetryDecision {
  if (!Number.isInteger(options.attempt) || options.attempt < 1) {
    throw new RangeError("attempt must be a positive integer");
  }
  if (outcome.status === "delivered") {
    return { action: "done" };
  }
  if (outcome.status === "invalid_token") {
    return { action: "drop_device_token" };
  }
  if (outcome.status === "rejected" || options.attempt >= (options.maxAttempts ?? 5)) {
    return { action: "give_up" };
  }
  const delayMs = Math.min(options.maxDelayMs ?? 300_000, (options.baseDelayMs ?? 1000) * 2 ** (options.attempt - 1));
  return { action: outcome.status === "rate_limited" ? "back_off" : "retry", delayMs };
}
