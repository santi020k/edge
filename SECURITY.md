# Security policy

## Supported versions

| Version                              | Receives                                            |
| :----------------------------------- | :-------------------------------------------------- |
| Latest minor of current release line | Bug fixes and security fixes.                       |
| Older minors                         | Upgrade to the latest minor in the same major line. |

All seven `@santi020k/edge-*` packages share one fixed version number. Santiago Molina maintains releases and approves every publication.

## Security guarantees

- Rate-limit stores hash client identifiers with an application-owned HMAC secret; raw IP addresses are never stored.
- Webhook verifiers (Stripe, Paddle, Lemon Squeezy) use constant-time signature comparison. Stripe and Paddle also enforce a replay timestamp window; Lemon Squeezy does not sign a timestamp, so consumers must deduplicate deliveries with `recordWebhookEventOnce`.
- Environment preflight and structured loggers redact credentials and never emit secret values.
- R2 upload helpers enforce MIME and magic-byte validation, `buildScopedObjectKey` rejects path traversal, and protected reads default to `Cache-Control: no-store`. `serveProtectedObject` serves the key it is given, so build keys with `buildScopedObjectKey` or an equivalent application check.
- `@santi020k/edge-apple` validates StoreKit JWS `x5c` chains to a pinned Apple Root CA - G3 fingerprint, including Apple's marker extensions and certificate validity at the signing time, before verifying the ES256 signature. It does not check OCSP revocation.
- Runtime packages depend exclusively on Web Standard Crypto APIs (`crypto.subtle`).

## Reporting a vulnerability

Do not open a public issue with vulnerability details, credentials, webhook secrets, or production customer data. Use [GitHub private vulnerability reporting](https://github.com/santi020k/edge/security/advisories/new) with:

- the affected package and version;
- a minimal reproduction with secrets removed;
- expected vs. observed security behavior.

Reports are acknowledged within five business days.
