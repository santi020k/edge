# Edge 1.0 release review

The compatibility baseline is [Edge and Edge Testing 0.9.0](https://github.com/santi020k/edge/releases/tag/v0.9.0).
The [release workflow](../CONTRIBUTING.md#releasing) versions them together.

## Public surface

| Area         | Keep compatible through 1.x                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Worker       | The eight `@santi020k/edge` imports for core, guard, email, R2, Apple, billing, push and AI, their public types and the Hono 4 and 5 peers |
| Requests     | Error codes, HTTP statuses, envelope fields, caller cancellation, opt-in upload deadlines and the default policy against automatic retries |
| Persistence  | Existing migration names and stored records, duplicate webhook detection, signed object scope and expiry                                   |
| Preflight    | The `edge-preflight` command, flags, exit statuses and JSON fields                                                                         |
| Node testing | `@santi020k/edge-testing` as an independent development dependency, with no Worker or Hono dependency                                      |

Use documented entry points. Error prose, internal modules and mock implementation details may
change. Removals, new required arguments and incompatible behavior require a major release.
Keep D1 migrations additive and review them in the application that owns the database.

## Upgrade and recovery

Keep all existing import paths. Update both packages together where both are used. The fixtures
use Node's local SQLite and file APIs. The Worker runs with no Node compatibility flag.
Use the preflight status and issue keys in automation. Reports use fixed reasons so schema
messages cannot echo inputs. A streamed upload is single use. Choose a replayable body if a
request needs retries and ensure the receiving service can handle duplicates.

## Release checks

1. Run `pnpm check` with Chromium installed. It includes runtime, fixture, Miniflare, website,
   accessibility and package checks.
2. Run `pnpm run check:consumer`. This installs the testing package alone, then exercises all
   eight Worker modules on Hono 4 and 5 without Zod or Node compatibility. It checks the CLI's
   three exit statuses, Node fixtures with Zod, public ESM exports and TypeScript declarations.
   Each version must read the other's synthetic D1 records and signed downloads, reject
   duplicate events and enforce expiry.
3. Review the release PR and both changelogs. After publication, verify both archives, npm
   provenance, the shared tag and the live documentation revision. Recheck both packages from
   the registry with `node scripts/check-consumer.mjs --registry` from that tag.
4. For an application rollback, restore the previous manifests and lockfile together. Keep the
   database, migration history and object keys intact. If only one archive reaches npm, allow
   registry propagation and rerun the release workflow at the same revision. Keep the tag.
