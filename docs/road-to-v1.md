# Edge release plan

## Published baseline

[0.6.0](https://github.com/santi020k/edge/releases/tag/v0.6.0) established the isolated Worker and
Node install checks. [0.7.0](https://github.com/santi020k/edge/releases/tag/v0.7.0) added required
upload streams and whole-file Miniflare migrations. The runtime and testing packages ship together.
[0.8.0](https://github.com/santi020k/edge/releases/tag/v0.8.0) added total deadlines for outgoing
requests and recovery after a failed migration file in SQLite and Miniflare.

## 0.9.0 · Incoming request bodies

Keep the incoming read deadline opt-in. Check caller cancellation, a stalled upload, chunk buffer
reuse and exact byte limits. In Edge Testing, distinguish a cancelled upload from a request that
already reached its handler.

Run `pnpm check` and `pnpm run check:consumer`. The packed Worker must handle a stalled upload
with Hono 4 and 5, without Zod or Node compatibility. Exercise all eight runtime subpaths and
the preflight command. Keep secrets out of diagnostics.

Run the Node fixture with Zod 4 and Edge Testing. Check migration replay, duplicate billing events,
authorized R2 reads and orphan cleanup. Compare both packages with 0.8.0, including exported values
and types, public class members, command paths, engines and peers.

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
