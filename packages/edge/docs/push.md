# `@santi020k/edge/push`

Web-standard browser Web Push and Android FCM HTTP v1 delivery for Cloudflare Workers. Runs solely on Web Crypto and
`fetch` with no Node.js built-ins and no runtime dependencies beyond `@santi020k/edge/core`.

- **Web Push (RFC 8030, RFC 8291, RFC 8292)**
  - `isAllowedWebPushEndpoint` and `DEFAULT_WEB_PUSH_HOSTS`: Rejects non-HTTPS, credentialed, or unknown push endpoints
    before storing or calling them.
  - `createVapidTokenGenerator`: Validates uncompressed P-256 VAPID keys, caches origin-scoped ES256 `Authorization`
    headers, and exposes the public key for browser subscription setup.
  - `encryptWebPushPayload`: Pure Web Crypto RFC 8291 `aes128gcm` encryption (ephemeral P-256 ECDH, HKDF-SHA-256,
    AES-128-GCM).
  - `sendWebPushNotification`: Sends either privacy-first empty wake pushes or RFC 8291 encrypted pushes with
    `redirect: "manual"`, bounded timeouts, and body cancellation.
- **FCM HTTP v1**
  - `FCM_MESSAGING_SCOPE`, `createFcmClient`, and `sendFcmNotification`: Sends messages to Firebase Cloud Messaging
    HTTP v1 using any OAuth token source (including `createGoogleServiceAccountTokenSource` from
    `@santi020k/edge/billing`), refreshes once on 401, and parses structured FCM error details.
- **Subscriptions**
  - `createPushSubscriptionStore` and `PUSH_SUBSCRIPTIONS_MIGRATION_SQL`: Keeps every Web Push, FCM, and APNs device of
    a user in one D1 table, sends one notification to all of them, and removes the ones the provider reports dead.
- **Retry decisions**
  - `decidePushRetry`: Maps any Web Push or FCM outcome into `done`, `drop_subscription`, `retry`, `back_off`, or
    `give_up` while respecting server `Retry-After` headers.

## Install

[Build the local packages](https://edge.santi020k.com/quickstart/#install) and install `@santi020k/edge` with Hono 4.

For FCM HTTP v1 with a Google service account, take the token source from `@santi020k/edge/billing`; it ships in the
same package.

## Web Push

### Validate endpoints at subscription time

Validate every browser-supplied `endpoint` before storing it in D1 so a malicious client cannot turn your Worker into
an SSRF proxy. The example below uses the optional `zod` peer (`npm install zod@4`).

```ts
import { isAllowedWebPushEndpoint } from "@santi020k/edge/push";
import { z } from "zod";

export const subscribeSchema = z.object({
  endpoint: z
    .string()
    .trim()
    .max(2048)
    .refine((value) => isAllowedWebPushEndpoint(value), "Unsupported push provider"),
  keys: z
    .object({
      auth: z.string().trim().min(16),
      p256dh: z.string().trim().length(87),
    })
    .optional(),
});
```

### Send a wake push or encrypted payload

Reuse one `VapidTokenGenerator` per Worker isolate so the P-256 key and origin JWTs are cached across sends:

```ts
import {
  createVapidTokenGenerator,
  decidePushRetry,
  sendWebPushNotification,
  type VapidTokenGenerator,
} from "@santi020k/edge/push";

let vapid: VapidTokenGenerator | undefined;
const getVapid = (env: { APP_ORIGIN: string; PUSH_PRIVATE_KEY: string; PUSH_PUBLIC_KEY: string }) =>
  (vapid ??= createVapidTokenGenerator({
    privateKey: env.PUSH_PRIVATE_KEY,
    publicKey: env.PUSH_PUBLIC_KEY,
    subject: env.APP_ORIGIN,
  }));

// Privacy-first empty push (RFC 8030): no user data leaves the Worker.
const wakeOutcome = await sendWebPushNotification({
  endpoint: subscription.endpoint,
  vapid: getVapid(env),
});

// Or send an RFC 8291 aes128gcm encrypted payload when the subscription carries keys:
const encryptedOutcome = await sendWebPushNotification({
  endpoint: subscription.endpoint,
  payload: JSON.stringify({ title: "Reminder", url: "/inbox" }),
  subscriptionKeys: subscription.keys,
  vapid: getVapid(env),
});

const decision = decidePushRetry(encryptedOutcome, { attempt: 1 });
if (decision.action === "drop_subscription") {
  await deleteSubscription(env.DB, subscription.endpoint);
}
```

## FCM HTTP v1

Pair `createFcmClient` with `createGoogleServiceAccountTokenSource` from `@santi020k/edge/billing`:

```ts
import { createGoogleServiceAccountTokenSource } from "@santi020k/edge/billing";
import { createFcmClient, decidePushRetry, FCM_MESSAGING_SCOPE } from "@santi020k/edge/push";

const serviceAccount = JSON.parse(env.FCM_SERVICE_ACCOUNT_JSON);
const tokenSource = createGoogleServiceAccountTokenSource({
  scopes: [FCM_MESSAGING_SCOPE],
  serviceAccount: {
    clientEmail: serviceAccount.client_email,
    privateKeyId: serviceAccount.private_key_id,
    privateKeyPem: serviceAccount.private_key,
  },
});

const fcm = createFcmClient({ projectId: serviceAccount.project_id, tokenSource });

const outcome = await fcm.send({
  android: { priority: "high" },
  data: { eventType: "sync", groupId },
  token: devicePushToken,
});

const decision = decidePushRetry(outcome, { attempt: message.attempts });
```

## Notify every device of a user

Store each device when the client registers it, then send to all of a user's devices at once. Each platform gets its
own sender, so APNs stays in `@santi020k/edge/apple` and this package needs no Apple code:

```ts
import { sendApnsNotification } from "@santi020k/edge/apple";
import { createPushSubscriptionStore, sendWebPushNotification } from "@santi020k/edge/push";

const store = createPushSubscriptionStore(env.DB);

// When the browser or app registers.
await store.save({ keys: subscription.keys, platform: "web", subject: userId, target: subscription.endpoint });
await store.save({ platform: "apns", subject: userId, target: deviceToken });

// When something happens.
const report = await store.notifySubject({
  senders: {
    apns: (device) =>
      sendApnsNotification({ deviceToken: device.target, payload: { aps: { alert } }, token: apnsJwt, topic }),
    fcm: (device) => fcm.send({ notification: { body, title }, token: device.target }),
    web: (device) =>
      sendWebPushNotification({
        endpoint: device.target,
        payload: JSON.stringify({ body, title }),
        ...(device.keys ? { subscriptionKeys: device.keys } : {}),
        vapid,
      }),
  },
  subject: userId,
});
```

`notifySubject` removes every device whose sender reports `invalid_token`, returns the other failures in
`report.failed` for `decidePushRetry`, and keeps devices whose sender threw in `report.errors`. Call
`store.removeSubject(userId)` when the account is deleted. Add `PUSH_SUBSCRIPTIONS_MIGRATION_SQL` to a D1 migration
first; it is safe to apply again.

## Retries

`decidePushRetry(outcome, { attempt })` mirrors `@santi020k/edge/apple`'s `decideApnsRetry`:

| `action`            | Outcome                                                  | What to do                                                                          |
| ------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `done`              | `delivered`                                              | Nothing.                                                                            |
| `drop_subscription` | `invalid_token` (Web Push 404/410, FCM `UNREGISTERED`)   | Delete the stored subscription or registration token.                               |
| `retry`             | `retryable` (5xx, timeout, network error)                | Resend after `delayMs`.                                                             |
| `back_off`          | `rate_limited` (429, FCM `QUOTA_EXCEEDED`)               | Resend after `delayMs` (at least `Retry-After` when sent), and slow down sends.     |
| `give_up`           | `rejected` (3xx/4xx config error) or `attempt` maxed out | Stop retrying; do not delete valid subscriptions on sender or key misconfiguration. |

## Behavior and limits

- **`createPushSubscriptionStore`** keeps one row per `platform` + `target`. Saving a device that is already stored
  under another subject moves it to the new subject, so a shared device never notifies the previous user. `save`
  checks `web` endpoints against the push allowlist and APNs tokens for hex format before writing, and refuses
  encryption keys on `fcm` and `apns` devices. `notifySubject` sends to all devices concurrently and never retries.
- **`isAllowedWebPushEndpoint`** accepts only `https:` URLs up to 2048 characters without credentials, explicit ports,
  or fragments on `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `web.push.apple.com`, `*.push.apple.com`,
  or `*.notify.windows.com`. Override with `allowedHosts` only for controlled gateways or tests.
- **Cloudflare Workers redirects:** `sendWebPushNotification` and `sendFcmNotification` pass `redirect: "manual"`
  (Workers refuses `redirect: "error"`) and classify any 3xx response as `rejected` after canceling its body so signed
  VAPID or Google OAuth headers never reach another host.
- **Encryption ceiling:** `encryptWebPushPayload` caps plaintext at `WEB_PUSH_MAX_PLAINTEXT_BYTES` (`3993` bytes) so
  the 86-byte `aes128gcm` header, 1-byte record delimiter, and 16-byte GCM tag always stay within the 4096-byte push
  service limit. Passing `payload` without `subscriptionKeys` throws `TypeError` so plaintext is never sent unencrypted.
- **FCM token hygiene:** Only the FCM error code `UNREGISTERED` maps to `invalid_token`. A bare `404 NOT_FOUND`, which a
  wrong project ID or path can also cause, maps to `rejected`. `SENDER_ID_MISMATCH`, `THIRD_PARTY_AUTH_ERROR`, and `INVALID_ARGUMENT` map to `rejected` so one bad
  deployment cannot wipe stored Android tokens.
- **FCM 401 refresh:** On HTTP 401, `sendFcmNotification` calls `tokenSource.forget(token)` (if provided) and retries
  once with a freshly minted token.
