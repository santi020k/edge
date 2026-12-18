# Contributing

Use Node.js 22.23.4 or newer and pnpm 12.29.0 for workspace development. Read [AGENTS.md](AGENTS.md) before changing code.

## Local setup

```sh
pnpm install --frozen-lockfile
pnpm hooks:install
pnpm build
pnpm test
```

Install [Quality CLI 4.1.0](https://github.com/santi020k/quality/releases/tag/v4.1.0) before running the hook installer. `.quality-version` pins that release.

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

Use `pnpm commit` for Conventional Commits. All seven publishable packages share one version number under `quality release`.

## Releasing

Describe every change that package consumers can observe with a change file in [`.changeset`](.changeset):

```sh
quality release add minor -p @santi020k/edge-guard -m "What changed and how to adopt it"
quality release status
```

Prepare a release from an up-to-date `main` on a `release/v<semver>` branch:

```sh
pnpm release:version   # bumps the fixed group, writes each package's CHANGELOG.md, removes the used change files
pnpm verify
pnpm release:pack
```

Merging the `release/v<semver>` pull request starts `Release packages`, which verifies the merged commit, publishes the
exact tarballs to npm through trusted publishing in the `production` environment, then creates the `v<semver>` tag and
the GitHub Release.

npm trusted publishing can only publish a new version of a package that already exists, so each package's first
version is published by hand (`pnpm --filter './packages/*' publish --access public`). After that, configure this
trusted publisher on every package: owner `santi020k`, repository `edge`, workflow `release-package.yml`, environment
`production`.
