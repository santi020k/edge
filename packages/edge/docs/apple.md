# `@santi020k/edge/apple`

Web-standard Apple primitives for Cloudflare Workers. Everything runs on Web Crypto and `fetch`, with no Node.js
built-ins and no runtime dependencies besides `@santi020k/edge/core`.

- **StoreKit 2 verification**
  - `verifyAppStoreSignedTransaction`: Verifies a `signedTransactionInfo` JWS against Apple's certificate chain, then
    enforces bundle ID, environment, revocation and expiry.
  - `verifyAppStoreSignedRenewalInfo`: Verifies a `signedRenewalInfo` JWS and returns its typed renewal fields.
  - `verifyAppleSignedJws`: The same chain and signature check for any Apple-signed JWS, returning the raw payload.
  - `decodeCompactJws`: Decodes a compact JWS without verifying it.
  - `APPLE_ROOT_CA_G3_SHA256`: The pinned SHA-256 fingerprint of Apple Root CA - G3.
- **App Store Server Notifications V2**
  - `verifyAppStoreServerNotification`: Verifies a notification's `signedPayload`, the app it belongs to, and the
    transaction and renewal info nested in it.
- **App Store Server API**
  - `createAppStoreServerApiClient`: Gets transactions, subscription statuses and transaction history, and requests test
    notifications. Every signed payload in a response is verified before it reaches you.
- **App Store Connect API**
  - `createAppStoreConnectTokenGenerator`: Signs and caches ES256 bearer JWTs (`aud: "appstoreconnect-v1"`) for App
    Store Connect APIs (Analytics, TestFlight, Releases) or StoreKit Server API (when `bundleId` is set).
- **Sign in with Apple**
  - `createAppleIdJwksCache` and `verifyAppleIdentityToken`: Verifies RS256 Sign in with Apple identity tokens against
    `https://appleid.apple.com/auth/keys`, including SHA-256 `nonce` matching and multi-client audience checks.
- **APNs**
  - `createApnsTokenGenerator`: Signs and caches ES256 APNs provider tokens from a `.p8` key.
  - `sendApnsNotification`: Sends one notification and classifies the outcome (`delivered`, `invalid_token`,
    `rate_limited`, `retryable`, `rejected`).
  - `decideApnsRetry`: Turns an outcome into the next step: done, drop the device token, retry, back off, or give up.

## Install

[Build the local packages](https://edge.santi020k.com/quickstart/#install) and install `@santi020k/edge` with Hono 4.

The examples below use a Hono Worker with `@santi020k/edge/core`'s error handler, which turns every `EdgeError` into a
JSON error response with its status:

```ts
import { createErrorHandler } from "@santi020k/edge/core";
import { Hono } from "hono";

type Env = {
  Bindings: {
    APNS_KEY_ID: string;
    APNS_P8: string; // secret: the APNs .p8 file contents
    APPLE_APP_ID: string; // your app's Apple ID, the number in its App Store URL
    APPLE_BUNDLE_ID: string;
    APPLE_TEAM_ID: string;
    APP_STORE_ISSUER_ID: string;
    APP_STORE_KEY_ID: string;
    APP_STORE_PRIVATE_KEY: string; // secret: the In-App Purchase .p8 file contents
    DB: D1Database;
  };
};

const app = new Hono<Env>();
app.onError(createErrorHandler());
```

## Trust model

Apple signs StoreKit transactions, renewal info, server notifications and App Store Server API payloads as JWS whose
`x5c` header carries the signing chain `[leaf, intermediate, root]`. Every function in this package that reads one of
them validates it the way Apple's App Store Server Library does:

1. `x5c` must hold exactly three DER certificates, and the root must byte-match a pinned fingerprint. Only
   Apple Root CA - G3 (`APPLE_ROOT_CA_G3_SHA256`) is trusted unless you pass `trustedRootFingerprints`.
2. The intermediate must be signed by the root, be a CA, and carry Apple's WWDR marker extension
   (`1.2.840.113635.100.6.2.1`). The leaf must be signed by the intermediate and carry Apple's App Store signing marker
   (`1.2.840.113635.100.6.11.1`).
3. All three certificates must be valid at the payload's `signedDate` (or now, when there is none). Like Apple's
   library with online checks off, this keeps historical transactions verifiable after Apple rotates its leaf
   certificate.
4. The ES256 signature is verified with the leaf's P-256 key.

OCSP revocation is not checked. If you need it, confirm sensitive purchases with the App Store Server API.

Signature checks alone do not stop replay across apps: Apple signs every app's payloads with the same chain. That is why
each helper also checks the bundle ID (and, where you ask for it, the environment and app Apple ID) after the signature.

`trustedRootFingerprints` exists for tests that sign with generated chains. `trustedPublicKey` skips chain validation
and verifies with a key you supply. Use it only for Xcode StoreKit Testing, whose transactions are signed by your local
StoreKit certificate rather than Apple's chain, and never with a key taken from the JWS's own `x5c` header.

## Verify a purchase from your app

After a purchase, send the transaction's JWS from the app (`VerificationResult.jwsRepresentation` in StoreKit 2) to your
Worker:

```ts
import { verifyAppStoreSignedTransaction } from "@santi020k/edge/apple";

app.post("/purchases/apple", async (c) => {
  const { signedTransactionInfo } = await c.req.json<{ signedTransactionInfo: string }>();
  const transaction = await verifyAppStoreSignedTransaction({
    expectedBundleId: c.env.APPLE_BUNDLE_ID,
    expectedEnvironment: "Production",
    jws: signedTransactionInfo,
  });
  // transaction.signedDate is a good `eventAt` for @santi020k/edge/billing's upsertEntitlement.
  return c.json({ expiresDate: transaction.expiresDate, productId: transaction.productId });
});
```

`verifyAppStoreSignedTransaction` rejects revoked transactions and, unless you pass `allowExpired`, expired ones. The
result holds the identifiers plus the optional fields you usually need, such as `appAccountToken`, `purchaseDate`,
`type`, `transactionReason` and `subscriptionGroupIdentifier`. Optional fields appear only when Apple sends them with the
documented JSON type. For any other field, call `verifyAppleSignedJws` and read its payload yourself.

Transactions can omit `expiresDate` and `revocationDate`. When present, each must be a non-negative safe integer
in epoch milliseconds. A malformed date rejects the transaction even with `allowExpired` or inside a server
notification. This keeps an invalid date from turning into a grant without an expiry. The billing helper
`appStoreTransactionToEntitlement` checks these dates too and throws `RangeError` for invalid values.

### Renewal info

```ts
import { verifyAppStoreSignedRenewalInfo, verifyAppStoreSignedTransaction } from "@santi020k/edge/apple";
import { EdgeError } from "@santi020k/edge/core";

const transaction = await verifyAppStoreSignedTransaction({
  allowExpired: true,
  expectedBundleId: c.env.APPLE_BUNDLE_ID,
  expectedEnvironment: "Production",
  jws: signedTransactionInfo,
});
const renewal = await verifyAppStoreSignedRenewalInfo({ expectedEnvironment: "Production", jws: signedRenewalInfo });
if (renewal.originalTransactionId !== transaction.originalTransactionId) {
  throw new EdgeError("Renewal info does not match the transaction", { code: "renewal_mismatch", status: 400 });
}
const willRenew = renewal.autoRenewStatus === 1;
```

Apple's renewal info carries no bundle ID, so `verifyAppStoreSignedRenewalInfo` can only check the chain, the signature
and the environment. Bind it to your app through a verified transaction with the same `originalTransactionId`, as above.
`verifyAppStoreServerNotification` and the App Store Server API client do that binding for you: the bundle check happens
on the notification body and on the transaction next to each renewal info.

## App Store Server Notifications V2

In App Store Connect, set your app's App Store Server Notifications URL (Version 2) to a route like this one:

```ts
import { verifyAppStoreServerNotification } from "@santi020k/edge/apple";
import { appStoreTransactionToEntitlement, createEntitlementLedger } from "@santi020k/edge/billing";

app.post("/webhooks/app-store", async (c) => {
  const { signedPayload } = await c.req.json<{ signedPayload: string }>();
  const notification = await verifyAppStoreServerNotification({
    expectedAppAppleId: Number(c.env.APPLE_APP_ID),
    expectedBundleId: c.env.APPLE_BUNDLE_ID,
    expectedEnvironment: "Production",
    signedPayload,
  });

  const ledger = createEntitlementLedger(c.env.DB);
  if (!(await ledger.recordWebhookEventOnce("apple", notification.notificationUUID, notification.notificationType))) {
    return c.body(null, 200); // Apple retried a notification you already handled
  }
  try {
    // Your app passes the user's ID (a UUID) as appAccountToken at purchase time; without it, link nothing.
    const { transaction } = notification;
    if (transaction?.appAccountToken) {
      // Covers purchases, renewals, expiries and refunds: a revoked transaction maps to "revoked".
      await ledger.upsertEntitlement({
        ...appStoreTransactionToEntitlement(transaction),
        productKey: "pro",
        subjectId: transaction.appAccountToken,
      });
    }
  } catch (error) {
    await ledger.forgetWebhookEvent("apple", notification.notificationUUID); // so Apple's retry runs it again
    throw error;
  }
  return c.body(null, 200);
});
```

What `verifyAppStoreServerNotification` checks, in order:

1. The outer JWS chain and signature, then `notificationType`, `notificationUUID` and `signedDate`.
2. That exactly one body is present, and that its `bundleId` equals `expectedBundleId`. Apple sends `data` for purchase
   events, `summary` for `RENEWAL_EXTENSION` / `SUMMARY`, `externalPurchaseToken` for `EXTERNAL_PURCHASE_TOKEN`, `appData`
   for `RESCIND_CONSENT` and `unclaimInfo` for `UNCLAIM_SEATS`. A payload with none of them is rejected, because it
   names no app.
3. The environment against `expectedEnvironment`, if set. External purchase tokens carry no environment, so, like
   Apple's library, a token whose `externalPurchaseId` starts with `SANDBOX` counts as `Sandbox`.
4. `appAppleId` against `expectedAppAppleId`, if set. Apple omits `appAppleId` in Sandbox, so it is required only in
   Production.
5. For a `data` body, the nested `signedTransactionInfo` and `signedRenewalInfo`, with the same trust settings. The
   transaction must belong to `expectedBundleId`, and both must come from the notification's environment.

The result has `notificationType`, `subtype`, `notificationUUID`, `signedDate`, `environment`, `bundleId`,
`appAppleId`, `status` (`data.status`), the verified `transaction` and `renewalInfo` when present, and the whole
decoded `payload` for anything else (for example `summary` counts or an `externalPurchaseToken`). Nested JWS strings
inside `payload` are not verified; `appData.signedAppTransactionInfo`, for instance, still needs `verifyAppleSignedJws`.

Notifications report expired, refunded and revoked transactions, so the nested `transaction` is returned rather than
rejected in those cases: check `revocationDate`, `revocationReason` and `expiresDate` yourself.

### Deduplicate by `notificationUUID`

Apple treats any HTTP 200 to 206 as delivered. For other statuses it retries a version 2 notification five times in
production (1, 12, 24, 48 and 72 hours after the previous attempt) and sends it only once in Sandbox. A retry carries the
same `notificationUUID`, so record it and skip what you have already processed. `recordWebhookEventOnce` marks the UUID
as seen immediately, so the example calls `forgetWebhookEvent` when processing fails; otherwise Apple's retry would be
skipped. A verification failure throws an `EdgeError` with a 4xx status, which
Apple also retries, so a misconfigured bundle ID or environment shows up as repeated deliveries rather than lost ones.

If you need both environments on one URL, leave `expectedEnvironment` unset and branch on `notification.environment`.

## App Store Server API

Create an In-App Purchase key in App Store Connect (Users and Access, Integrations, In-App Purchase). Note its key ID
and the issuer ID shown on that page, and store the downloaded `.p8` file as a secret:

```sh
wrangler secret put APP_STORE_PRIVATE_KEY < SubscriptionKey_2X9R4HXF34.p8
```

```ts
import { type AppStoreServerApiClient, createAppStoreServerApiClient } from "@santi020k/edge/apple";

// One client per isolate, so requests share its cached token.
let appStore: AppStoreServerApiClient | undefined;
const getAppStore = (env: Env["Bindings"]) =>
  (appStore ??= createAppStoreServerApiClient({
    bundleId: env.APPLE_BUNDLE_ID,
    environment: "Production",
    issuerId: env.APP_STORE_ISSUER_ID,
    keyId: env.APP_STORE_KEY_ID,
    privateKeyPem: env.APP_STORE_PRIVATE_KEY,
  }));

app.get("/me/subscriptions", async (c) => {
  const originalTransactionId = await findOriginalTransactionId(c); // from your own user record
  const { data } = await getAppStore(c.env).getAllSubscriptionStatuses(originalTransactionId, { status: [1, 4] });
  return c.json(
    data.flatMap((group) =>
      group.lastTransactions.map(({ renewalInfo, status, transaction }) => ({
        expiresDate: transaction.expiresDate,
        productId: transaction.productId,
        status, // 1 active, 2 expired, 3 billing retry, 4 grace period, 5 revoked
        willRenew: renewalInfo.autoRenewStatus === 1,
      })),
    ),
  );
});
```

| Method                                               | Endpoint                                       | Returns                                                                                                                                                                    |
| ---------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getTransactionInfo(transactionId)`                  | `GET /inApps/v1/transactions/{transactionId}`  | The verified transaction.                                                                                                                                                  |
| `getAllSubscriptionStatuses(transactionId, filter?)` | `GET /inApps/v1/subscriptions/{transactionId}` | `appAppleId` and `data[]`: per subscription group, `lastTransactions[]` with `status`, `transaction` and `renewalInfo`, all verified. `filter.status` limits the statuses. |
| `getTransactionHistory(transactionId, query?)`       | `GET /inApps/v2/history/{transactionId}`       | One page of up to 20 verified `transactions`, plus `revision` and `hasMore`.                                                                                               |
| `requestTestNotification()`                          | `POST /inApps/v1/notifications/test`           | `{ testNotificationToken }`. Apple then sends a `TEST` notification to your URL.                                                                                           |

`getAllSubscriptionStatuses` and `getTransactionHistory` accept any transaction ID, original transaction ID or app
transaction ID of the customer; `getTransactionInfo` takes a transaction or original transaction ID. Results include
expired, refunded and revoked transactions, so check `expiresDate` and `revocationDate`.

Page through the history by sending the previous `revision` with the same filters:

```ts
import type { AppStoreTransactionHistoryQuery } from "@santi020k/edge/apple";

let query: AppStoreTransactionHistoryQuery = { productTypes: ["AUTO_RENEWABLE"], sort: "ASCENDING" };
for (;;) {
  const page = await getAppStore(env).getTransactionHistory(originalTransactionId, query);
  for (const transaction of page.transactions) {
    // …
  }
  if (!page.hasMore) break;
  query = { ...query, revision: page.revision };
}
```

The query also accepts `startDate` and `endDate` (UNIX milliseconds), `productIds`, `subscriptionGroupIdentifiers`,
`inAppOwnershipType` and `revoked`.

How the client behaves:

- It calls `https://api.storekit.apple.com` or `https://api.storekit-sandbox.apple.com`, the hosts Apple has recommended
  since May 2026. The older `api.storekit.itunes.apple.com` hosts still work.
- Each request carries an ES256 token with header `{ alg, kid, typ: "JWT" }` and claims
  `{ iss, iat, exp, aud: "appstoreconnect-v1", bid }`. Apple rejects an `exp` more than 60 minutes after `iat`; the client
  issues tokens valid for 10 minutes and reuses each one until a minute before it expires. Concurrent requests share one
  signing operation. Apple's guide suggests a fresh token per request; reuse within that short window is what keeps
  signing off the hot path.
- Transaction IDs must be decimal strings and are percent-encoded into the path. A malformed ID or filter throws before
  any request is sent.
- The private key is imported once, on the first request. The token and the key never appear in errors.
- `fetcher` and `now` replace the network and the clock in tests, and `trustedRootFingerprints` lets test chains verify.

### Errors

| Code                             | Status                                               | When                                                                                                                                                            |
| -------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_store_invalid_request`      | 400                                                  | A transaction ID that is not a decimal string, or an invalid filter. No request is sent.                                                                        |
| `app_store_api_error`            | 400 or 404 as Apple sent them, 503 for 429, else 502 | Apple answered with an error, or the request itself failed. `details` holds `appleStatus` and, when Apple sends them, `appleErrorCode` and `appleErrorMessage`. |
| `app_store_api_invalid_response` | 502                                                  | The body was not the documented JSON, or a signed payload in it failed verification. `cause` holds the verification error.                                      |

On a 429, Apple's `Retry-After` header is a UNIX time in milliseconds. The client exposes it as `details.retryAt`
(milliseconds) and sets a standard `Retry-After` header, in seconds, on the error, which `createErrorHandler` forwards:

```ts
try {
  await getAppStore(env).getTransactionInfo(transactionId);
} catch (error) {
  if (error instanceof EdgeError && error.code === "app_store_api_error" && error.details?.appleErrorCode === 4040010) {
    // TransactionIdNotFoundError
  }
  throw error;
}
```

A misconfigured key, key ID or issuer ID surfaces as `app_store_api_error` with `appleStatus: 401` and status 502. An
invalid `.p8` key throws a plain `Error` that names the option without echoing the key.

## App Store Connect API tokens

For App Store Connect APIs outside StoreKit (such as Analytics Reports, TestFlight, or Releases), use
`createAppStoreConnectTokenGenerator` to sign and cache short-lived ES256 tokens (`aud: "appstoreconnect-v1"`):

```ts
import { createAppStoreConnectTokenGenerator } from "@santi020k/edge/apple";

const ascTokens = createAppStoreConnectTokenGenerator({
  issuerId: env.APP_STORE_CONNECT_ISSUER_ID,
  keyId: env.APP_STORE_CONNECT_KEY_ID,
  privateKeyPem: env.APP_STORE_CONNECT_PRIVATE_KEY,
  scope: ["GET /v1/analyticsReportRequests"],
});

const response = await fetch("https://api.appstoreconnect.apple.com/v1/apps", {
  headers: { Authorization: `Bearer ${await ascTokens.getToken()}` },
});
```

Tokens default to 15 minutes (App Store Connect's maximum is 20 minutes; StoreKit Server API keys with `bundleId`
allow up to 60 minutes) and refresh automatically 60 seconds before expiry. Escaped `\n` sequences in PEM secrets are
accepted.

## Sign in with Apple

Verify native iOS, macOS, or web Sign in with Apple identity tokens without external JWT libraries:

```ts
import { createAppleIdJwksCache, verifyAppleIdentityToken } from "@santi020k/edge/apple";

// Reuse one cache per Worker isolate so Apple's JWKS is shared across sign-ins.
const appleIdKeys = createAppleIdJwksCache();

const claims = await verifyAppleIdentityToken({
  clientId: env.APPLE_CLIENT_ID,
  expectedNonceHash: challengeRow.nonceHash, // or pass raw `expectedNonce` to SHA-256 hash automatically
  identityToken,
  jwksCache: appleIdKeys,
  maxTokenAgeSeconds: 600,
});
```

`verifyAppleIdentityToken` enforces `RS256`, `iss: "https://appleid.apple.com"`, `aud` matching `clientId` (single ID
or array), `exp`/`iat`, `sub` (non-empty, at most 255 characters), and constant-time `nonce` matching. Apple's string
booleans (`email_verified: "true"`, `is_private_email: "true"`) are normalized to `emailVerified` and `isPrivateEmail`.
Verification failures throw `401 apple_id_*` `EdgeError`s, and JWKS outages throw `503 apple_id_certs_unavailable`.

## APNs

```ts
import { type ApnsTokenGenerator, createApnsTokenGenerator, sendApnsNotification } from "@santi020k/edge/apple";

// One generator per isolate, so pushes share its cached provider token.
let apns: ApnsTokenGenerator | undefined;
const getApns = (env: Env["Bindings"]) =>
  (apns ??= createApnsTokenGenerator({
    keyId: env.APNS_KEY_ID,
    privateKeyPem: env.APNS_P8,
    teamId: env.APPLE_TEAM_ID,
  }));

const outcome = await sendApnsNotification({
  deviceToken,
  payload: { aps: { alert: { body: "Your export is ready", title: "Edge" } } },
  token: await getApns(env).getToken(),
  topic: env.APPLE_BUNDLE_ID,
});
```

### Retries

`decideApnsRetry(outcome, { attempt })` returns one of:

| `action`            | Outcome                                        | What to do                                                                                          |
| ------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `done`              | `delivered`                                    | Nothing.                                                                                            |
| `drop_device_token` | `invalid_token` (410 `Unregistered`)           | Delete the device token: Apple says to stop sending to it.                                          |
| `retry`             | `retryable` (5xx)                              | Resend after `delayMs`.                                                                             |
| `back_off`          | `rate_limited` (429)                           | Resend after `delayMs`, and send less often to that device.                                         |
| `give_up`           | `rejected`, or `attempt` reached `maxAttempts` | Stop. A rejection such as `BadTopic`, `PayloadTooLarge` or `InvalidProviderToken` fails every time. |

`attempt` counts the attempts made so far, starting at 1. Delays start at `baseDelayMs` (1000) and double per attempt up
to `maxDelayMs` (300000); `maxAttempts` defaults to 5. With Cloudflare Queues:

```ts
import { decideApnsRetry, sendApnsNotification } from "@santi020k/edge/apple";

export default {
  async queue(batch: MessageBatch<{ deviceToken: string; title: string }>, env: Env["Bindings"]) {
    for (const message of batch.messages) {
      const outcome = await sendApnsNotification({
        deviceToken: message.body.deviceToken,
        payload: { aps: { alert: { title: message.body.title } } },
        token: await getApns(env).getToken(),
        topic: env.APPLE_BUNDLE_ID,
      });
      const decision = decideApnsRetry(outcome, { attempt: message.attempts });
      if (decision.action === "retry" || decision.action === "back_off") {
        message.retry({ delaySeconds: Math.ceil(decision.delayMs / 1000) });
        continue;
      }
      if (decision.action === "drop_device_token") {
        await removeDeviceToken(env, message.body.deviceToken);
      }
      message.ack();
    }
  },
};
```

`BadDeviceToken` and `DeviceTokenNotForTopic` are `rejected`, not `invalid_token`: APNs also returns them for every
token when `sandbox` or `topic` is wrong, and dropping on them would let one misconfigured deploy delete all your
tokens. If one token keeps getting them while others deliver, delete it yourself.
`sendApnsNotification` lets a `fetch` that throws (DNS, TLS or protocol failure) reject; treat that like `retryable`.

### HTTP/2 on Cloudflare Workers

APNs accepts only HTTP/2. Cloudflare's documentation does not say which HTTP version a Worker's outbound `fetch` uses
with third-party hosts. In [cloudflare/workerd#4841](https://github.com/cloudflare/workerd/issues/4841), a workerd
maintainer explains that `workerd` itself, and so local `wrangler dev`, has no HTTP/2 support, so APNs requests fail
locally, while deployed Workers send requests through Cloudflare's proxy stack, which "apparently" upgrades them to
HTTP/2 before reaching the origin. The reporter confirms the same code works in production. The same thread has an
unanswered December 2026 report of the request failing from a deployed Cron Trigger.

Treat APNs delivery from a deployed Worker as observed but undocumented: send a Sandbox push from your deployed Worker
before relying on it, stub `fetcher` in local development and tests, and monitor for `fetch` failures.

### APNs details

- Provider tokens contain `{ alg: "ES256", kid }` and `{ iss: teamId, iat }`. The cached token lifetime is clamped to
  1200–3000 seconds (APNs rejects tokens older than one hour and throttles refreshes more frequent than every
  20 minutes); default 2700.
- Device tokens must be 32–256 hex characters. `priority` defaults to 5 for `background` pushes (APNs rejects 10) and
  10 otherwise. A `403 ExpiredProviderToken` is reported as `rejected`; the generator cache is not invalidated
  automatically.

## Verification errors

| Code                          | Status | When                                                                                          |
| ----------------------------- | ------ | --------------------------------------------------------------------------------------------- |
| `apple_jws_malformed`         | 400    | Not a compact JWS (including a missing or non-string `signedPayload` or nested JWS field).    |
| `apple_jws_alg`               | 401    | The header `alg` is not `ES256`.                                                              |
| `apple_jws_signature`         | 401    | The signature does not verify, or is not the 64-byte `r \|\| s` form.                         |
| `apple_certificate_invalid`   | 401    | The `x5c` chain fails any check in the trust model.                                           |
| `apple_jws_payload`           | 400    | Invalid required field, environment, transaction expiry or revocation date.                   |
| `apple_bundle_mismatch`       | 403    | The payload belongs to another app, or a notification names no app.                           |
| `apple_environment_mismatch`  | 403    | The environment differs from `expectedEnvironment` or from the enclosing notification.        |
| `apple_app_apple_id_mismatch` | 403    | A notification's `appAppleId` differs from `expectedAppAppleId`, or is missing in Production. |
| `apple_transaction_revoked`   | 403    | `verifyAppStoreSignedTransaction` only: the transaction has a `revocationDate`.               |
| `apple_transaction_expired`   | 403    | `verifyAppStoreSignedTransaction` only: `expiresDate` has passed and `allowExpired` is off.   |

`verifyAppleSignedJws` throws a plain `Error` if `trustedPublicKey` is not an ECDSA P-256 public key. Only `Production`
and `Sandbox` environments are accepted.
