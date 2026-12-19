# @santi020k/edge-email

## 0.4.0

### Patch Changes

- Updated dependency: @santi020k/edge-core@0.4.0

## 0.3.0

### Minor Changes

- `createEmailPreviewHandler` serves a local inbox viewer for `createLocalMemoryTransport`: a list of captured messages, each message's headers, its HTML in a sandboxed frame, and its plain text. It answers only `localhost`, `127.0.0.1`, and `[::1]`. ([e347091](https://github.com/santi020k/edge/commit/e34709113dc99155bf9db03f0f143eca92a840bf))

### Patch Changes

- Updated dependency: @santi020k/edge-core@0.3.0

## 0.2.0

### Patch Changes

- `createLocalMemoryTransport` requires a localhost `origin` on every construction, and messages reject header-injection control characters, list separators in a single address, and more than 50 recipients.

- Packages now ship their TypeScript sources, so source maps and go-to-definition resolve to real files.

- Updated dependency: @santi020k/edge-core@0.2.0

## 0.1.0

### Minor Changes

- Initial release.
