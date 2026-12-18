# `@santi020k/edge-apple`

Web-Standard Apple StoreKit 2 and APNs primitives for Cloudflare Workers:

- `verifyAppStoreSignedTransaction`: Verifies ES256 JWS signatures with a supplied verification key (or x5c leaf policy check) and enforces bundle ID, environment, revocation, and expiration rules.
- `createApnsTokenGenerator`: Signs and caches ES256 APNs provider JWTs using pure Web Crypto PKCS#8 keys (`crypto.subtle`).
- `sendApnsNotification`: Sends APNs HTTP/2 notifications and classifies outcomes (`delivered`, `invalid_token`, `rate_limited`, `retryable`, `rejected`) so apps know when to prune dead device tokens.

## Install

```sh
pnpm add @santi020k/edge-apple @santi020k/edge-core
```
