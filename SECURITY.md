# Security policy

## Supported versions

| Version                              | Receives                                            |
| :----------------------------------- | :-------------------------------------------------- |
| Latest minor of current release line | Bug fixes and security fixes.                       |
| Older minors                         | Upgrade to the latest minor in the same major line. |

All seven `@santi020k/edge-*` packages share one fixed version number. Santiago Molina maintains releases and approves every publication.

## Security guarantees

- Rate-limit stores hash client identifiers with an application-owned HMAC secret; raw IP addresses are never stored.
- Webhook verifiers (Stripe, Paddle, Lemon Squeezy) enforce constant-time signature comparison and replay timestamp windows.
- Environment preflight and structured loggers redact credentials and never emit secret values.
- R2 upload helpers enforce MIME and magic-byte validation, block path traversal, and default protected reads to `Cache-Control: no-store`.
- Runtime packages depend exclusively on Web Standard Crypto APIs (`crypto.subtle`).

## Reporting a vulnerability

Do not open a public issue with vulnerability details, credentials, webhook secrets, or production customer data. Use [GitHub private vulnerability reporting](https://github.com/santi020k/edge/security/advisories/new) with:

- the affected package and version;
- a minimal reproduction with secrets removed;
- expected vs. observed security behavior.

Reports are acknowledged within five business days.
