---
"@santi020k/edge": minor
---

`@santi020k/edge/core`: Add createSecretVault (AES-256-GCM encryption at rest with HKDF-SHA-256, optional AAD tenant binding, and key rotation via previousSecrets and reseal), hashPassword and verifyPassword (Workers-compatible 100,000-iteration PBKDF2-SHA256), safeFetch and parseRetryAfterMs (Workers-safe outbound HTTP with redirect blocking, timeouts, host allowlists, and bounded retries), and createJwksCache and verifyJwksJwt (Web Crypto RS256/ES256 remote JWKS verification). Widen hmacSha256Bytes, hmacSha256Hex, and hmacSha256Base64Url to accept raw Uint8Array payloads.
