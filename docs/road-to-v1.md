# Edge release plan

## Published baseline

[0.6.0](https://github.com/santi020k/edge/releases/tag/v0.6.0) established the isolated Worker and
Node install checks. [0.7.0](https://github.com/santi020k/edge/releases/tag/v0.7.0) added required
upload streams and whole-file Miniflare migrations. The runtime and testing packages ship together.

## 0.8.0 · Request deadlines and migration recovery

Run `pnpm check` and `pnpm run check:consumer`. The packed Worker checks exercise the Hono 4 peer
floor and the workspace Hono 5 version without Zod or Node compatibility. Keep all eight runtime
subpaths importable. Check the environment preflight exit code and verify that diagnostics omit the
synthetic input. Test caller cancellation both during a request and between attempts.

The Node fixture adds Zod 4 and Edge Testing. Apply migrations twice, replay a billing event and
check an authorized R2 read and orphan cleanup. Verify that a failed SQLite or Miniflare file can
be retried while earlier successful files stay recorded. Finally, compare public runtime and testing
exports with 0.7.0. Compare class constructors and their public members across the two installs.

## 1.0.0 · Compatibility

1. Upgrade two Worker applications in isolated copies. Run their API tests, restore the previous
   manifests and lockfiles and repeat. Keep live databases, buckets and provider credentials out
   of this rehearsal.
2. Run both versions against the same synthetic data. Check stored records, duplicate events,
   signed downloads, error codes and CLI exit statuses. Review type-only exports and ensure that
   the Worker bundle excludes the CLI, Node built-ins and testing helpers.
3. Record the exact revisions, versions, tests and recovery steps. Follow
   [Releasing](../CONTRIBUTING.md#releasing). Verify both npm archives, their provenance, the Git
   tag and the live documentation revision. If npm accepts a package before serving it, wait for
   the registry and retry the failed job. Keep the same release version and tag.
