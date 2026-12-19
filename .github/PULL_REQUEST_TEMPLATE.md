## Outcome

Describe the user-visible or operational result of this pull request.

## Verification

- [ ] `pnpm verify`
- [ ] Relevant Worker, D1, R2, or browser evidence is included
- [ ] No secret, webhook signing key, APNs key, raw client IP, or production record appears in the diff or logs

## Release and data safety

- [ ] Package-facing changes include a change file from `quality release add`, or this PR is labeled `skip-changelog`
- [ ] SQL migration constants stay additive and idempotent, and consumers can review them before applying
- [ ] `@santi020k/edge` subpaths still use only Web Standard APIs (`node:*` imports stay in `@santi020k/edge-testing`)
- [ ] Release PRs include migration notes plus rollback or forward-recovery steps
