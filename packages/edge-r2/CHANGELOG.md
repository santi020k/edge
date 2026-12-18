# @santi020k/edge-r2

## 0.2.0

### Patch Changes

- Match complete magic-byte signatures, validate `maxBytes` and token lifetimes, parse signed-token claims defensively, serve only inline-safe content types inline, and chunk orphan deletes to the R2 limit of 1000 keys per request.

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

- Updated dependency: @santi020k/edge-core@0.2.0

## 0.1.0

### Minor Changes

- Initial release.
