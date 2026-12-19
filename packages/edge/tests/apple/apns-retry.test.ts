import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFetchMock } from "@santi020k/edge-testing";
import { type ApnsOutcome, decideApnsRetry, sendApnsNotification } from "../../src/apple/index.js";

const failure = (status: "invalid_token" | "rate_limited" | "rejected" | "retryable", statusCode: number) =>
  ({ reason: "Reason", status, statusCode }) satisfies ApnsOutcome;

describe("decideApnsRetry", () => {
  it("maps each outcome to done, drop, retry, back off or give up", () => {
    assert.deepEqual(decideApnsRetry({ status: "delivered" }, { attempt: 1 }), { action: "done" });
    assert.deepEqual(decideApnsRetry(failure("invalid_token", 410), { attempt: 1 }), {
      action: "drop_device_token",
    });
    assert.deepEqual(decideApnsRetry(failure("rejected", 403), { attempt: 1 }), { action: "give_up" });
    assert.deepEqual(decideApnsRetry(failure("retryable", 503), { attempt: 1 }), { action: "retry", delayMs: 1000 });
    assert.deepEqual(decideApnsRetry(failure("rate_limited", 429), { attempt: 2 }), {
      action: "back_off",
      delayMs: 2000,
    });
  });

  it("backs off exponentially, caps the delay and gives up after maxAttempts", () => {
    const retryable = failure("retryable", 500);
    assert.deepEqual(decideApnsRetry(retryable, { attempt: 4 }), { action: "retry", delayMs: 8000 });
    assert.deepEqual(decideApnsRetry(retryable, { attempt: 4, baseDelayMs: 500, maxDelayMs: 3000 }), {
      action: "retry",
      delayMs: 3000,
    });
    assert.deepEqual(decideApnsRetry(retryable, { attempt: 5 }), { action: "give_up" });
    assert.deepEqual(decideApnsRetry(retryable, { attempt: 9, maxAttempts: 10 }), {
      action: "retry",
      delayMs: 256_000,
    });
    assert.deepEqual(decideApnsRetry(retryable, { attempt: 10, maxAttempts: 10 }), { action: "give_up" });
    // A device token stays invalid however many attempts remain.
    assert.deepEqual(decideApnsRetry(failure("invalid_token", 400), { attempt: 99 }), {
      action: "drop_device_token",
    });
    for (const attempt of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => decideApnsRetry(retryable, { attempt }), RangeError);
    }
  });

  it("drops device tokens that APNs reports as unregistered", async () => {
    const outcome = await sendApnsNotification({
      deviceToken: "ab".repeat(32),
      fetcher: createFetchMock(() => Response.json({ reason: "Unregistered" }, { status: 410 })).fetch,
      payload: { aps: { alert: "Ready" } },
      token: "jwt",
      topic: "com.santi020k.postlens",
    });
    assert.deepEqual(decideApnsRetry(outcome, { attempt: 1 }), { action: "drop_device_token" });
  });
});
