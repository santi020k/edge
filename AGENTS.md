# Edge repository instructions

- Keep this repository independent from every consuming product. Consumers share protocol policy and Cloudflare Workers primitives, never secrets, databases, R2 buckets, webhook signing keys, APNs certificates, or billing state.
- Use Web Standard APIs (`crypto.subtle`, `fetch`, `URL`, `Headers`, `Response`) in every `@santi020k/edge` subpath so it executes identically in Cloudflare `workerd` and Node.js 22+. Only `@santi020k/edge-testing` and the `edge-preflight` CLI (`packages/edge/src/core/cli/`, which no subpath entry imports) may import Node-only built-ins such as `node:sqlite`.
- Never persist raw client IP addresses in rate-limit tables; always hash with an application-owned HMAC secret.
- Never print secret values in environment preflight reports, structured logs, or error envelopes.
- Keep D1 SQL migrations additive, idempotent, and explicitly reviewed by consuming applications.
- `tsc` is TypeScript 7 (`typescript-7` in the catalog). It has no JavaScript API, so `typescript` resolves to Microsoft's TypeScript 6 package for `astro check` and knip. Drop the alias once those tools support 7.
- Run `pnpm check` before handoff.
