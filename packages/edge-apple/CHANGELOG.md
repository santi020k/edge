# @santi020k/edge-apple

## 0.4.0

### Minor Changes

- `sendApnsNotification` reports `BadDeviceToken` and `DeviceTokenNotForTopic` as `rejected` instead of `invalid_token`, so `decideApnsRetry` no longer deletes device tokens when the cause is a wrong `topic` or `sandbox` setting that affects every token. Only 410 `Unregistered` drops a token. ([770ccfb](https://github.com/santi020k/edge/commit/770ccfb8719efa870c2a22295474a4bdb98478dc))

### Patch Changes

- Updated dependency: @santi020k/edge-core@0.4.0

## 0.3.0

### Minor Changes

- Add `verifyAppStoreServerNotification` for App Store Server Notifications V2, `verifyAppStoreSignedRenewalInfo`, an App Store Server API client (`createAppStoreServerApiClient`) that verifies every signed payload it returns, and `decideApnsRetry` for APNs delivery retries. Verified transactions now also include optional fields such as `appAccountToken`, `purchaseDate` and `type` when Apple sends them. ([b59e36e](https://github.com/santi020k/edge/commit/b59e36eaf62f11b999e8bfcbd52c1650f76dcf15))

### Patch Changes

- Updated dependency: @santi020k/edge-core@0.3.0

## 0.2.0

### Minor Changes

- Verify StoreKit 2 JWS `x5c` chains to Apple Root CA - G3 with Web Crypto only. `verifyAppleSignedJws` checks the pinned root fingerprint, the Apple WWDR and leaf marker extensions, every signature in the chain, and certificate validity at the payload `signedDate`, so real App Store transactions verify without a caller-supplied key.

    - **Breaking:** the `publicKey` option of `verifyAppStoreSignedTransaction` is now `trustedPublicKey` and is optional. When given, it must be a P-256 key and the chain is skipped.
    - A chain that fails validation is rejected with `apple_certificate_invalid` (HTTP 401).

### Patch Changes

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

- Updated dependency: @santi020k/edge-core@0.2.0

## 0.1.0

### Minor Changes

- Initial release.
