# @santi020k/edge-testing

## 1.0.0

### Major Changes

- Stabilize the eight Edge runtime imports and the separate Node testing package. In `@santi020k/edge/core`, stream uploads once in Node and Workers and ignore malformed retry delays. Use preflight exit statuses and issue keys for automation. Reports use fixed reasons to keep custom schema messages private. Update Edge Testing alongside Edge. ([#14](https://github.com/santi020k/edge/pull/14))

## 0.9.0

### Minor Changes

- Set `timeoutMs` on `readBodyBytes` or `readJsonBody` to stop a stalled upload with `408 body_timeout`. Both readers now honor request cancellation and preserve bytes when a producer reuses its buffer. Edge Testing's `createFetchMock` honors cancellation during upload and while waiting for a response. ([#12](https://github.com/santi020k/edge/pull/12))

## 0.8.0

### Minor Changes

- Set `totalTimeoutMs` on `safeFetch` to limit attempts and retry delays together. Caller cancellation stops pending retries. Body readers reject a consumed or locked stream with `invalid_body` and return size errors without waiting for a cloned stream. ([#10](https://github.com/santi020k/edge/pull/10))

  SQLite tests now roll back each failed migration and its tracking row together. Use the existing migration list to retry from the failed file.

## 0.7.0

### Minor Changes

- Set `requireBody` on Edge body readers to distinguish missing uploads from empty streams. Use `readD1Migrations` with file URLs and `applyMiniflareMigrations` from `@santi020k/edge-testing` to run multiline SQL files and their tracking rows atomically in local D1 tests. ([#8](https://github.com/santi020k/edge/pull/8))

## 0.6.0

- Released with its version group.

## 0.5.0

### Minor Changes

- Add createRs256TestSigner, createVapidTestKeyPair, and createWebPushTestSubscription (with RFC 8291 decrypt helpers), export privateKeyPem from createEs256TestSigner, and record raw bodyBytes on createFetchMock requests. ([61437aa](https://github.com/santi020k/edge/commit/61437aad56a2b2271d90b23362e6b50d2b108411))

## 0.4.0

- Released with its version group.

## 0.3.0

### Minor Changes

- New fixtures: `readD1Migrations` and `applyD1Migrations` apply a Wrangler migrations directory to the mock D1, `createMockKvNamespace` and `createMockDurableObjectState` model KV and Durable Object storage, `mockTurnstileSiteverify` and `mockResendEmails` are ready-made fetch handlers, and `createEs256TestSigner` signs compact ES256 JWS for trusted-key verifiers. ([0214d2a](https://github.com/santi020k/edge/commit/0214d2af9dc4232f8e4c9fe3001228693da6a0a9))

## 0.2.0

### Patch Changes

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

- The fetch mock applies `init` overrides to `Request` inputs, and the R2 mock lists keys in binary order like R2.

## 0.1.0

### Minor Changes

- Initial release.
