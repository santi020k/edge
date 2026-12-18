# @santi020k/edge-core

## 0.2.0

### Patch Changes

- Harden the shared primitives: `base64UrlDecode` rejects malformed input, `createErrorHandler` keeps Hono `HTTPException` client errors in the error envelope and survives a throwing `onError` reporter, `EdgeError` accepts a `cause` that is never serialized, logs redact nested arrays and more secret-like keys, env validation messages never echo the offending value, and `strictCors` always sends `Vary: Origin` and compares origins case-insensitively.

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

## 0.1.0

### Minor Changes

- Initial release.
