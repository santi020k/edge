# @santi020k/edge-r2

## 0.4.0

### Patch Changes

- Updated dependency: @santi020k/edge-core@0.4.0

## 0.3.0

### Minor Changes

- `deleteOwnerObjects` deletes every object one owner has across namespaces, in bounded batches, for account deletion. It validates the owner and namespaces so a crafted owner ID can never widen the prefix to other owners. ([c210389](https://github.com/santi020k/edge/commit/c21038997eb7d09038e3cf2e9ef015d85a4ccddd))

### Patch Changes

- Updated dependency: @santi020k/edge-core@0.3.0

## 0.2.0

### Patch Changes

- Match complete magic-byte signatures, validate `maxBytes` and token lifetimes, parse signed-token claims defensively, serve only inline-safe content types inline, and chunk orphan deletes to the R2 limit of 1000 keys per request.

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

- Updated dependency: @santi020k/edge-core@0.2.0

## 0.1.0

### Minor Changes

- Initial release.
