# Contributing

Use Node.js 22.23.4 or newer and pnpm 12.30.1 for workspace development. Read [AGENTS.md](AGENTS.md) before changing code.

## Local setup

```sh
pnpm install --frozen-lockfile
pnpm hooks:install
pnpm build
pnpm test
```

Install [Quality CLI 4.3.0](https://github.com/santi020k/quality/releases/tag/v4.3.0) before running the hook installer. `.quality-version` pins that release.

Run the documentation website locally:

```sh
pnpm dev:website
```

## Lint, formatting, and spelling

`pnpm lint` runs [Pawl](https://pawl.santi020k.com) (Biome under `@santi020k/pawl-policy`), [Astro Doctor](https://doctor.santi020k.com), [Tilde](https://github.com/santi020k/tilde), and Knip. Run `pnpm format` for safe fixes, and `pnpm exec pawl sync` after changing `pawl.config.json`.

## Before opening a pull request

```sh
pnpm verify
```

Use `pnpm commit` for Conventional Commits. `@santi020k/edge` and `@santi020k/edge-testing` share one version number under `quality release`.

## Website deployment

The [website workflow](.github/workflows/deploy-website.yml) builds and tests the documentation on
`main`. A separate runner downloads the verified artifact. Only the deployment step receives Cloudflare
credentials. The npm release job uses its own `production` environment and trusted publishing.

| Setting                    | Value                                                       |
| -------------------------- | ----------------------------------------------------------- |
| Cloudflare Worker          | `santi020k-edge-website`                                    |
| Custom domain              | `edge.santi020k.com`                                        |
| Doppler project and config | `edge/prd`                                                  |
| GitHub Actions sync        | `santi020k/edge` → `website-production`, branch `main` only |

Store `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` as secrets in this Doppler config. Keep
application secrets out of it. Use a separate expiring token with Editor access to this Worker.
The initial domain setup requires Workers Routes Write for the `santi020k.com` zone. Keep that permission
out of the routine deploy token.
[Cloudflare documents the permission scopes](https://developers.cloudflare.com/workers/authorization/workers/).
Rotate the token in Doppler and verify the GitHub sync before revoking the previous token.

Run these checks from the repository root. The secret listing shows names and dates only.

```sh
pnpm check
pnpm --filter @santi020k/edge-website exec wrangler deploy --dry-run
gh secret list --repo santi020k/edge --env website-production
quality deploy plan --target website
```

### First launch and recovery

1. In Cloudflare, confirm that `edge.santi020k.com` is attached to `santi020k-edge-website`.
   Before the first website build, the Worker returns a temporary HTTP 503 with indexing disabled.
2. Check the install examples against npm before launch. A push to `main` that changes the site
   runs **Deploy website**. To retry an unchanged build, run it on `main` with **force**.
3. Confirm the temporary response has been replaced. Quality writes the deployed commit to
   `/release.json` and checks it alongside the key routes.

Routine deployments preserve the domain. If the mapping is ever missing, verify that the hostname
is free. From an approved checkout on `main`, use an owner session to check the build with
`pnpm --filter @santi020k/edge-website exec wrangler deploy --domain edge.santi020k.com --dry-run`.
Then `pnpm --filter @santi020k/edge-website run deploy` publishes the build and attaches the domain.
Stop if Cloudflare reports a conflict. Rerun the workflow with **force** to verify the revision.

If deployment fails after uploading, compare that revision with the workflow
commit before retrying. To recover, revert the website change on `main` and rerun **Deploy website**
with **force** if the planner sees no difference. Keep package tags intact.

## Releasing

Releases are automatic. Describe every change that package consumers can observe with a change file in
[`.changeset`](.changeset), in the same pull request as the change:

```sh
quality release add minor -p @santi020k/edge -m '`@santi020k/edge/guard`: what changed and how to adopt it'
quality release status
```

Both packages share one version, so one change file moves both. Start the message with the subpath it changes,
such as `` `@santi020k/edge/guard`: ``, so the changelog says where the change is. The **Release** workflow does the rest:

1. On each pull request, its summary shows what merging would release.
2. After each merge to `main`, it applies the pending change files on `release/next`: the new version in every
   `package.json`, each package's `CHANGELOG.md`, and the lockfile. It opens or updates the release pull request and
   starts CI on that branch. While change files are pending, the workflow waits for the version bump
   so it cannot publish new code under the previous version.
3. Merging the release pull request publishes the version. The workflow runs `pnpm verify` and
   `pnpm run check:consumer` on the merged commit. It installs the packed modules in a clean project,
   publishes the exact tarballs to npm through trusted publishing in the `production` environment, waits until npm
   serves them, then creates the annotated `v<version>` tag and the GitHub Release.

Never create, move, or delete a version tag by hand. When a run stops partway, run the workflow again: Quality reads the
tag, the GitHub Release, and npm first, and continues from what already exists.

### One-time setup

- In **Settings → Actions → General**, allow GitHub Actions to create pull requests, so the workflow can open the release
  pull request. A fine-grained `RELEASE_TOKEN` secret with write access to contents and pull requests works instead, and
  also starts every pull request workflow on the release pull request.
- npm trusted publishing can publish a new version of a package, but cannot create the package. Until npm has every
  package, the **Plan the release** job stops with "First npm publish needed". Signed in to npm as an owner of the
  `@santi020k` scope, publish the version that the release pull request prepared, from the merged commit:

  ```sh
  git switch main && git pull --ff-only
  pnpm install --frozen-lockfile
  pnpm run check:consumer
  pnpm --filter './packages/*' publish --access public
  ```

  Then run the Release workflow again. Quality skips the versions that npm already has, and creates the tag and the
  GitHub Release.
- On npmjs.com, add this trusted publisher to every package: owner `santi020k`, repository `edge`, workflow `release.yml`,
  environment `production`.
