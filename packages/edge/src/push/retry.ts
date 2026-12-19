export type PushOutcome =
  | { messageId?: string; status: "delivered"; statusCode: number }
  | {
      reason: string;
      retryAfterMs?: number;
      status: "invalid_token" | "rate_limited" | "rejected" | "retryable";
      statusCode: number;
    };

export interface PushRetryOptions {
  /** Attempts made so far, including the one that produced the outcome (for example Queues `message.attempts`). */
  attempt: number;
  /** Delay before the first retry; doubles on every later attempt. Defaults to 1000 ms. */
  baseDelayMs?: number;
  /** Total attempts before giving up. Defaults to 5. */
  maxAttempts?: number;
  /** Upper bound for any delay, including server `Retry-After`. Defaults to 300000 ms (5 minutes). */
  maxDelayMs?: number;
}

export type PushRetryDecision =
  /** `done`: delivered. `drop_subscription`: delete the subscription or token. `give_up`: stop retrying. */
  | { action: "done" | "drop_subscription" | "give_up" }
  /** `retry`: transient upstream failure (5xx or network). `back_off`: provider throttled (429). */
  | { action: "back_off" | "retry"; delayMs: number };

/**
 * Turns a Web Push or FCM delivery outcome into the next queue or cron action: stop, remove the dead subscription or
 * device token, resend after an exponential delay (honoring `Retry-After` when present), or give up.
 */
export function decidePushRetry(outcome: PushOutcome, options: PushRetryOptions): PushRetryDecision {
  if (!Number.isInteger(options.attempt) || options.attempt < 1) {
    throw new RangeError("attempt must be a positive integer");
  }
  const maxAttempts = options.maxAttempts ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const maxDelayMs = options.maxDelayMs ?? 300_000;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError("maxAttempts must be a positive integer");
  }
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 1 || !Number.isFinite(maxDelayMs) || maxDelayMs < 1) {
    throw new RangeError("baseDelayMs and maxDelayMs must be positive finite numbers");
  }
  if (outcome.status === "delivered") {
    return { action: "done" };
  }
  if (outcome.status === "invalid_token") {
    return { action: "drop_subscription" };
  }
  if (outcome.status === "rejected" || options.attempt >= maxAttempts) {
    return { action: "give_up" };
  }
  const exponential = baseDelayMs * 2 ** (options.attempt - 1);
  const candidate = outcome.retryAfterMs === undefined ? exponential : Math.max(exponential, outcome.retryAfterMs);
  const delayMs = Math.min(maxDelayMs, candidate);
  return { action: outcome.status === "rate_limited" ? "back_off" : "retry", delayMs };
}
