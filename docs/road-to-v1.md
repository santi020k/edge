# Edge release plan

These proposed milestones apply to `@santi020k/edge` and `@santi020k/edge-testing` together.
Record the commit, package versions and test results in each release pull request.

## 0.5.0 · First npm publication

[PR #3](https://github.com/santi020k/edge/pull/3) merged as `44e2444`. At planning time npm had
neither package and Quality reported the tag as absent. Pending changes for 0.6.0 do not change
the version that `quality release publish --dry-run` reads from the package manifests.

- Start from a clean checkout of the approved merge. Run `quality release check`, `pnpm check` and
  `quality release publish --dry-run`. Confirm both versions and the proposed tag match that commit.
- If the checks fail or a fix is required, hold publication and prepare a new version through Quality.
  Never ship later changes under 0.5.0. If 0.5.0 is skipped, the first approved version needs the same setup.
- Follow [Releasing](../CONTRIBUTING.md#releasing) for the first owner publication and trusted publishing.
  After a partial run, verify the versions on npm, finish only missing packages from the same commit,
  then rerun its Release workflow. Check that both installs work and the tag points to that commit.
  Never move a tag.

## 0.6.0 · Consumer installs and preflight

Run `pnpm --filter './packages/*' pack --pack-destination "$out"` with `out` set to a new absolute
directory outside the workspace. In a fresh project install the runtime tarball and Hono alone.
Type-check all eight subpaths with strict library checks and load them in a local Worker without Node
compatibility flags. Verify a synchronous `EnvSchema` parser works without Zod, then add Zod 4 and check
output inference. A throwing schema must fail `edge-preflight` without printing a planted test value.
Install the testing tarball as a development dependency and exercise the D1 and R2 fixtures under Node.

## 0.7.0 · Worker pilots

Pilot the packages in two applications with separate test resources. In one, apply reviewed D1
migrations twice and replay a billing event. Expect one entitlement change. In the other, test upload,
authorized download and orphan cleanup in R2. Confirm the previous Worker version still runs against
the updated schema. Use the pilot findings to select the next minor changes.

## 1.0.0 · Compatibility

Repeat the isolated install and both pilot upgrades from 0.7.0. Compare public types, error responses,
CLI exit codes and stored data with the previous release. Document any migration and prove recovery
before approving v1. Check that Worker bundles exclude the CLI, Node built-ins and test fixtures.
