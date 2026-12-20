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

From a checkout with dependencies installed, run `pnpm run check:consumer`. This builds and packs
both packages. It installs the tarballs in a temporary project using the workspace's locked Hono
and Zod versions. npm needs registry access for uncached peers. The check removes the project afterward.

- With only Edge and Hono installed, compile all eight public subpaths under strict TypeScript settings.
  Run a request through a synchronous `EnvSchema` parser in a local Worker without Node compatibility.
  Make sure the installed `edge-preflight` command fails on a throwing parser without printing its input.
- Add Zod 4 and the testing tarball as a development dependency. Check that `validateEnv` infers the
  transformed output type, then use Edge's D1 cache and protected R2 response with the Node fixtures.

### Before switching the guides to npm

Run `pnpm run pack:local` to create the same files that the isolated install uses. Copy the versioned
tarballs into a fresh project using both quickstart tabs and run `npm ci` with its new lockfile.
After every package is available at the same version, repeat the install from the registry. Only then
add npm links and registry commands to the guides, metadata and browser checks. Keep the local path
for testing changes before publication.

## 0.7.0 · Worker pilots

Pilot the packages in two applications with separate test resources. In one, apply reviewed D1
migrations twice and replay a billing event. Expect one entitlement change. In the other, test upload,
authorized download and orphan cleanup in R2. Confirm the previous Worker version still runs against
the updated schema. Use the pilot findings to select the next minor changes.

## 1.0.0 · Compatibility

Repeat the isolated install and both pilot upgrades from 0.7.0. Compare public types, error responses,
CLI exit codes and stored data with the previous release. Document any migration and prove recovery
before approving v1. Check that Worker bundles exclude the CLI, Node built-ins and test fixtures.
