import assert from "node:assert/strict";
import { createDecipheriv, createECDH, hkdfSync } from "node:crypto";
import { describe, it } from "node:test";
import {
  createFetchMock,
  createTestClock,
  createVapidTestKeyPair,
  createWebPushTestSubscription,
} from "@santi020k/edge-testing";
import { base64UrlDecode, base64UrlDecodeString, EdgeError } from "../../src/core/index.js";
import {
  createFcmClient,
  createVapidTokenGenerator,
  decidePushRetry,
  encryptWebPushPayload,
  FCM_MESSAGING_SCOPE,
  isAllowedWebPushEndpoint,
  sendFcmNotification,
  sendWebPushNotification,
  WEB_PUSH_MAX_PLAINTEXT_BYTES,
} from "../../src/push/index.js";

describe("@santi020k/edge/push endpoint allowlist", () => {
  it("accepts standard browser push hosts and rejects non-HTTPS, credentials, ports, hashes, and lookalikes", () => {
    assert.equal(isAllowedWebPushEndpoint("https://fcm.googleapis.com/fcm/send/abc"), true);
    assert.equal(isAllowedWebPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/abc"), true);
    assert.equal(isAllowedWebPushEndpoint("https://web.push.apple.com/Q123"), true);
    assert.equal(isAllowedWebPushEndpoint("https://api.push.apple.com/Q123"), true);
    assert.equal(isAllowedWebPushEndpoint("https://wns2-bl2p.notify.windows.com/w/?token=1"), true);

    assert.equal(isAllowedWebPushEndpoint("http://fcm.googleapis.com/fcm/send/abc"), false);
    assert.equal(isAllowedWebPushEndpoint("https://user:pass@fcm.googleapis.com/fcm/send/abc"), false);
    assert.equal(isAllowedWebPushEndpoint("https://fcm.googleapis.com:8443/fcm/send/abc"), false);
    assert.equal(isAllowedWebPushEndpoint("https://fcm.googleapis.com/fcm/send/abc#frag"), false);
    assert.equal(isAllowedWebPushEndpoint("https://evilpush.apple.com/abc"), false);
    assert.equal(isAllowedWebPushEndpoint("https://push.apple.com/abc"), false);
    assert.equal(isAllowedWebPushEndpoint("https://notify.windows.com/abc"), false);
    assert.equal(isAllowedWebPushEndpoint("https://169.254.169.254/latest/meta-data"), false);
    assert.equal(isAllowedWebPushEndpoint(" https://fcm.googleapis.com/fcm/send/abc "), false);
    assert.equal(isAllowedWebPushEndpoint(`https://fcm.googleapis.com/${"a".repeat(2050)}`), false);
  });
});

describe("@santi020k/edge/push VAPID and RFC 8291 encryption", () => {
  it("signs verifiable ES256 VAPID headers cached per origin and refreshes before expiry", async () => {
    const keys = await createVapidTestKeyPair();
    const clock = createTestClock(Date.UTC(2026, 6, 1, 12, 0, 0));
    const vapid = createVapidTokenGenerator({
      now: clock.now,
      privateKey: keys.privateKey,
      publicKey: keys.publicKey,
      subject: "mailto:ops@santi020k.com",
      ttlSeconds: 3600,
    });

    assert.equal(vapid.publicKey, keys.publicKey);
    const first = await vapid.getAuthorizationHeader("https://fcm.googleapis.com/fcm/send/token-1");
    const second = await vapid.getAuthorizationHeader("https://fcm.googleapis.com/fcm/send/token-2");
    assert.equal(first, second);

    const mozilla = await vapid.getAuthorizationHeader("https://updates.push.services.mozilla.com/wpush/v2/abc");
    assert.notEqual(mozilla, first);

    const match = /^vapid t=([^,]+), k=([\w-]{87})$/u.exec(first);
    assert.ok(match?.[1]);
    assert.equal(match[2], keys.publicKey);
    const [headerPart, payloadPart, sigPart] = match[1].split(".") as [string, string, string];
    const header = JSON.parse(base64UrlDecodeString(headerPart)) as Record<string, unknown>;
    const payload = JSON.parse(base64UrlDecodeString(payloadPart)) as Record<string, unknown>;
    assert.deepEqual(header, { alg: "ES256", typ: "JWT" });
    assert.equal(payload.aud, "https://fcm.googleapis.com");
    assert.equal(payload.sub, "mailto:ops@santi020k.com");

    const sigBytes = new Uint8Array(base64UrlDecode(sigPart));
    const valid = await crypto.subtle.verify(
      { hash: "SHA-256", name: "ECDSA" },
      keys.verifyKey,
      sigBytes,
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    );
    assert.equal(valid, true);

    clock.advance(3_541_000);
    const refreshed = await vapid.getAuthorizationHeader("https://fcm.googleapis.com/fcm/send/token-1");
    assert.notEqual(refreshed, first);
  });

  it("encrypts payloads with RFC 8291 aes128gcm verified by both Web Crypto and OpenSSL/node:crypto", async () => {
    const sub = await createWebPushTestSubscription();
    const message = JSON.stringify({ body: "Nueva notificación 🎉", title: "Edge Push" });
    const body = await encryptWebPushPayload({ keys: sub.keys, payload: message });

    // Header is 86 bytes + plaintext bytes + 1 delimiter (0x02) + 16 GCM tag.
    const plaintextLen = new TextEncoder().encode(message).byteLength;
    assert.equal(body.byteLength, 86 + plaintextLen + 1 + 16);
    assert.equal(await sub.decryptText(body), message);

    // Independent OpenSSL / node:crypto RFC 8291 decryption check using an OpenSSL-generated UA key pair.
    const uaEcdh = createECDH("prime256v1");
    uaEcdh.generateKeys();
    const uaPublic = uaEcdh.getPublicKey();
    const authSecret = new Uint8Array(16).fill(0x5a);
    const toB64u = (buf: Uint8Array) => Buffer.from(buf).toString("base64url");
    const encrypted = await encryptWebPushPayload({
      keys: { auth: toB64u(authSecret), p256dh: toB64u(uaPublic) },
      payload: "When I grow up, I want to be a watermelon",
    });

    const salt = encrypted.subarray(0, 16);
    const rs = new DataView(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength).getUint32(16, false);
    assert.equal(rs, 4096);
    assert.equal(encrypted[20], 65);
    const asPublic = encrypted.subarray(21, 86);
    const shared = uaEcdh.computeSecret(asPublic);
    const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
    const ikm = Buffer.from(hkdfSync("sha256", shared, authSecret, keyInfo, 32));
    const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
    const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
    const ciphertext = encrypted.subarray(86, encrypted.byteLength - 16);
    const authTag = encrypted.subarray(encrypted.byteLength - 16);
    const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    assert.equal(decrypted[decrypted.length - 1], 0x02);
    assert.equal(decrypted.subarray(0, -1).toString("utf8"), "When I grow up, I want to be a watermelon");

    // Enforces RFC 8291 size ceiling.
    await assert.rejects(
      () => encryptWebPushPayload({ keys: sub.keys, payload: new Uint8Array(WEB_PUSH_MAX_PLAINTEXT_BYTES + 1) }),
      (error: unknown) =>
        error instanceof EdgeError && error.code === "web_push_payload_too_large" && error.status === 413,
    );
  });

  it("sends both empty wake pushes and encrypted pushes, blocks redirects, and classifies HTTP outcomes", async () => {
    const vapidKeys = await createVapidTestKeyPair();
    const vapid = createVapidTokenGenerator({
      privateKey: vapidKeys.privateKey,
      publicKey: vapidKeys.publicKey,
      subject: "https://app.example.com",
    });
    const sub = await createWebPushTestSubscription();

    // Disallowed endpoint fails before any request.
    const neverMock = createFetchMock(() => new Response(null, { status: 201 }));
    await assert.rejects(
      () => sendWebPushNotification({ endpoint: "https://evil.example/push", fetcher: neverMock.fetch, vapid }),
      (error: unknown) =>
        error instanceof EdgeError && error.code === "web_push_invalid_endpoint" && error.status === 400,
    );
    assert.equal(neverMock.calls.length, 0);

    // Payload without subscriptionKeys is refused.
    await assert.rejects(
      () => sendWebPushNotification({ endpoint: sub.endpoint, fetcher: neverMock.fetch, payload: "plain", vapid }),
      TypeError,
    );

    // Empty wake push (privacy-first RFC 8030).
    const wakeMock = createFetchMock(
      () => new Response(null, { headers: { Location: "https://fcm.googleapis.com/m/1" }, status: 201 }),
    );
    const wakeOutcome = await sendWebPushNotification({
      endpoint: sub.endpoint,
      fetcher: wakeMock.fetch,
      topic: "daily-reminder",
      ttlSeconds: 1800,
      urgency: "high",
      vapid,
    });
    assert.deepEqual(wakeOutcome, {
      messageId: "https://fcm.googleapis.com/m/1",
      status: "delivered",
      statusCode: 201,
    });
    assert.equal(wakeMock.calls[0]?.headers["content-encoding"], undefined);
    assert.equal(wakeMock.calls[0]?.headers.ttl, "1800");
    assert.equal(wakeMock.calls[0]?.headers.urgency, "high");
    assert.equal(wakeMock.calls[0]?.headers.topic, "daily-reminder");

    // Encrypted push round-trips cleanly through the captured wire body.
    const encMock = createFetchMock(() => new Response(null, { status: 201 }));
    const encOutcome = await sendWebPushNotification({
      endpoint: sub.endpoint,
      fetcher: encMock.fetch,
      payload: '{"ok":true}',
      subscriptionKeys: sub.keys,
      vapid,
    });
    assert.equal(encOutcome.status, "delivered");
    assert.equal(encMock.calls[0]?.headers["content-encoding"], "aes128gcm");
    assert.ok(encMock.calls[0]?.bodyBytes);
    assert.equal(await sub.decryptText(encMock.calls[0].bodyBytes), '{"ok":true}');

    // Classifies 410, 429 + Retry-After, 503, 302 redirect, and network errors.
    const gone = await sendWebPushNotification({
      endpoint: sub.endpoint,
      fetcher: createFetchMock(() => new Response(null, { status: 410 })).fetch,
      vapid,
    });
    assert.deepEqual(gone, { reason: "unsubscribed", status: "invalid_token", statusCode: 410 });

    const limited = await sendWebPushNotification({
      endpoint: sub.endpoint,
      fetcher: createFetchMock(() => new Response(null, { headers: { "Retry-After": "45" }, status: 429 })).fetch,
      vapid,
    });
    assert.deepEqual(limited, {
      reason: "rate_limited",
      retryAfterMs: 45_000,
      status: "rate_limited",
      statusCode: 429,
    });

    const redirected = await sendWebPushNotification({
      endpoint: sub.endpoint,
      fetcher: createFetchMock(() => new Response(null, { headers: { Location: "https://evil.example" }, status: 302 }))
        .fetch,
      vapid,
    });
    assert.deepEqual(redirected, { reason: "redirect_blocked", status: "rejected", statusCode: 302 });

    const timeout = await sendWebPushNotification({
      endpoint: sub.endpoint,
      fetcher: () => Promise.reject(new DOMException("timed out", "TimeoutError")),
      vapid,
    });
    assert.deepEqual(timeout, { reason: "timeout", status: "retryable", statusCode: 0 });
  });
});

describe("@santi020k/edge/push FCM HTTP v1 and decidePushRetry", () => {
  it("delivers FCM v1 messages, refreshes once on 401, and classifies FCM error details", async () => {
    assert.equal(FCM_MESSAGING_SCOPE, "https://www.googleapis.com/auth/firebase.messaging");
    let tokenCounter = 0;
    const forgotten: string[] = [];
    const tokenSource = {
      forget: (token: string) => {
        forgotten.push(token);
      },
      getAccessToken: () => {
        tokenCounter += 1;
        return Promise.resolve(`access-token-${tokenCounter}`);
      },
    };

    let fcmCalls = 0;
    const mock = createFetchMock((request) => {
      fcmCalls += 1;
      if (fcmCalls === 1) {
        return Response.json({ error: { status: "UNAUTHENTICATED" } }, { status: 401 });
      }
      assert.equal(request.headers.authorization, "Bearer access-token-2");
      return Response.json({ name: "projects/my-app/messages/12345" }, { status: 200 });
    });

    const fcm = createFcmClient({ fetcher: mock.fetch, projectId: "my-app-prod", tokenSource });
    const delivered = await fcm.send({
      android: { priority: "high" },
      data: { eventType: "start", groupId: "grp_1" },
      token: "fcm-device-token-1",
    });
    assert.deepEqual(delivered, {
      messageId: "projects/my-app/messages/12345",
      status: "delivered",
      statusCode: 200,
    });
    assert.deepEqual(forgotten, ["access-token-1"]);

    // UNREGISTERED -> invalid_token (drop device token).
    const unregistered = await sendFcmNotification({
      fetcher: createFetchMock(() =>
        Response.json(
          {
            error: {
              details: [
                {
                  "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                  errorCode: "UNREGISTERED",
                },
              ],
              status: "NOT_FOUND",
            },
          },
          { status: 404 },
        ),
      ).fetch,
      message: { token: "dead-token" },
      projectId: "my-app-prod",
      tokenSource,
    });
    assert.deepEqual(unregistered, { reason: "UNREGISTERED", status: "invalid_token", statusCode: 404 });

    // A bare 404 without an FCM error code can mean a wrong project or path: keep the token.
    const bareNotFound = await sendFcmNotification({
      fetcher: createFetchMock(() => Response.json({ error: { status: "NOT_FOUND" } }, { status: 404 })).fetch,
      message: { token: "live-token" },
      projectId: "wrong-project",
      tokenSource,
    });
    assert.equal(bareNotFound.status, "rejected");

    // SENDER_ID_MISMATCH -> rejected (must NOT wipe device tokens on config error).
    const mismatch = await sendFcmNotification({
      fetcher: createFetchMock(() =>
        Response.json(
          {
            error: {
              details: [
                {
                  "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                  errorCode: "SENDER_ID_MISMATCH",
                },
              ],
              status: "PERMISSION_DENIED",
            },
          },
          { status: 403 },
        ),
      ).fetch,
      message: { token: "valid-token" },
      projectId: "my-app-prod",
      tokenSource,
    });
    assert.deepEqual(mismatch, { reason: "SENDER_ID_MISMATCH", status: "rejected", statusCode: 403 });

    // QUOTA_EXCEEDED + Retry-After -> rate_limited.
    const quota = await sendFcmNotification({
      fetcher: createFetchMock(() =>
        Response.json(
          {
            error: {
              details: [
                {
                  "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                  errorCode: "QUOTA_EXCEEDED",
                },
              ],
              status: "RESOURCE_EXHAUSTED",
            },
          },
          { headers: { "Retry-After": "12" }, status: 429 },
        ),
      ).fetch,
      message: { topic: "updates" },
      projectId: "my-app-prod",
      tokenSource,
    });
    assert.deepEqual(quota, {
      reason: "QUOTA_EXCEEDED",
      retryAfterMs: 12_000,
      status: "rate_limited",
      statusCode: 429,
    });

    // Rejects invalid projectId and messages without exactly one target.
    await assert.rejects(
      () => sendFcmNotification({ message: { token: "t" }, projectId: "../evil", tokenSource }),
      (error: unknown) => error instanceof EdgeError && error.code === "fcm_invalid_project_id",
    );
    await assert.rejects(
      () => sendFcmNotification({ message: { token: "t", topic: "x" }, projectId: "my-app-prod", tokenSource }),
      (error: unknown) => error instanceof EdgeError && error.code === "fcm_invalid_message",
    );
  });

  it("turns push outcomes into exponential retry decisions honoring Retry-After", () => {
    assert.deepEqual(decidePushRetry({ status: "delivered", statusCode: 201 }, { attempt: 1 }), { action: "done" });
    assert.deepEqual(
      decidePushRetry({ reason: "unsubscribed", status: "invalid_token", statusCode: 410 }, { attempt: 1 }),
      { action: "drop_subscription" },
    );
    assert.deepEqual(
      decidePushRetry({ reason: "SENDER_ID_MISMATCH", status: "rejected", statusCode: 403 }, { attempt: 1 }),
      { action: "give_up" },
    );
    assert.deepEqual(
      decidePushRetry({ reason: "server_error", status: "retryable", statusCode: 503 }, { attempt: 3 }),
      { action: "retry", delayMs: 4000 },
    );
    assert.deepEqual(
      decidePushRetry(
        { reason: "rate_limited", retryAfterMs: 30_000, status: "rate_limited", statusCode: 429 },
        { attempt: 1, maxDelayMs: 20_000 },
      ),
      { action: "back_off", delayMs: 20_000 },
    );
    assert.deepEqual(
      decidePushRetry({ reason: "server_error", status: "retryable", statusCode: 503 }, { attempt: 5, maxAttempts: 5 }),
      { action: "give_up" },
    );
  });
});
