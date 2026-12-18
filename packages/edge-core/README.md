# `@santi020k/edge-core`

Web-standard runtime primitives for Hono applications on Cloudflare Workers:

- **Web Crypto helpers:** `hmacSha256Hex`, `hmacSha256Base64Url`, `timingSafeEqual`, `hashIdentifier`, `randomToken`, `base64UrlEncode`, `base64UrlDecode`.
- **Error envelopes:** `EdgeError`, `createErrorHandler`, and `createNotFoundHandler` with safe request IDs and zero stack-trace leaks.
- **Environment preflight:** `validateEnv` and `formatPreflightReport` using Zod 4 without ever printing secret values.
- **Middleware:** `securityHeaders`, `strictCors`, `requestIdMiddleware`.
- **Health checks:** `createHealthRoute` with pluggable dependency probes and `Cache-Control: no-store`.
- **Redacted JSON logging:** `createLogger` with automatic credential scrubbing.

## Install

```sh
pnpm add @santi020k/edge-core hono
```
