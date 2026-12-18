# `@santi020k/edge-apple`

Web-standard Apple StoreKit 2 and APNs primitives for Cloudflare Workers:

- `verifyAppStoreSignedTransaction`: Validates the StoreKit 2 JWS `x5c` certificate chain to Apple Root CA - G3, verifies the ES256 signature with the leaf key, then enforces bundle ID, environment, revocation, and expiration rules.
- `verifyAppleSignedJws`: The same chain and signature verification for any Apple-signed JWS, such as App Store Server Notifications V2 `signedPayload` or `signedRenewalInfo`.
- `APPLE_ROOT_CA_G3_SHA256`: The pinned SHA-256 fingerprint of Apple Root CA - G3.
- `decodeCompactJws`: Decodes a compact JWS without verifying it.
- `createApnsTokenGenerator`: Signs and caches ES256 APNs provider JWTs from a PKCS#8 `.p8` key using `crypto.subtle`.
- `sendApnsNotification`: Sends one APNs notification through `fetch` and classifies the outcome (`delivered`, `invalid_token`, `rate_limited`, `retryable`, `rejected`).

## Install

```sh
pnpm add @santi020k/edge-apple @santi020k/edge-core
```

## Trust model

App Store JWS payloads carry their signing chain `[leaf, intermediate, root]` in the `x5c` header. By default,
`verifyAppleSignedJws` and `verifyAppStoreSignedTransaction` validate it the way Apple's App Store Server Library does,
using only Web Crypto (no dependencies, runs on Workers):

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

`trustedPublicKey` skips chain validation and verifies with a key you supply. Use it only for Xcode StoreKit Testing,
whose transactions are signed by your local StoreKit certificate rather than Apple's chain, and never with a key taken
from the JWS's own `x5c` header.

## Usage

```ts
import { createApnsTokenGenerator, sendApnsNotification, verifyAppStoreSignedTransaction } from "@santi020k/edge-apple";

const transaction = await verifyAppStoreSignedTransaction({
  expectedBundleId: "com.example.app",
  expectedEnvironment: "Production",
  jws: signedTransactionInfo,
});
// transaction.signedDate is a good `eventAt` for @santi020k/edge-billing's upsertEntitlement.

const apns = createApnsTokenGenerator({
  keyId: env.APNS_KEY_ID,
  privateKeyPem: env.APNS_P8,
  teamId: env.APPLE_TEAM_ID,
});
const outcome = await sendApnsNotification({
  deviceToken,
  payload: { aps: { alert: { body: "Your export is ready", title: "Edge" } } },
  token: await apns.getToken(),
  topic: "com.example.app",
});
if (outcome.status === "invalid_token") {
  await removeDeviceToken(deviceToken);
}
```

## Behavior and limits

- Chain failures throw `401 apple_certificate_invalid`; a bad JWS signature throws `401 apple_jws_signature`.
- `verifyAppStoreSignedTransaction` requires `alg: "ES256"` and a 64-byte raw `r || s` signature (the JWS format, which is also what Web Crypto produces and verifies). It throws a plain `Error` if `trustedPublicKey` is not an ECDSA P-256 public key. It rejects a payload with `revocationDate` and, unless `allowExpired` is set, one whose `expiresDate` (milliseconds) is not in the future. Only `Production` and `Sandbox` environments are accepted.
- `decodeCompactJws` throws `400 apple_jws_malformed` for malformed input and performs no verification.
- APNs provider tokens contain `{ alg: "ES256", kid }` and `{ iss: teamId, iat }`. The cached token lifetime is clamped to 1200–3000 seconds (APNs rejects tokens older than one hour and throttles refreshes more frequent than every 20 minutes); default 2700.
- APNs requires HTTP/2. `sendApnsNotification` uses the `fetch` you pass (default: global `fetch`); confirm that your runtime negotiates HTTP/2 with `api.push.apple.com` before relying on it in production.
- Device tokens must be 32–256 hex characters. `priority` defaults to 5 for `background` pushes (APNs rejects 10) and 10 otherwise. A `403 ExpiredProviderToken` is reported as `rejected`; the generator cache is not invalidated automatically.
