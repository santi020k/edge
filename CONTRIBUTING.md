# Contributing

Use Node.js 22.23.4 or newer and pnpm 12.29.0 for workspace development. Read [AGENTS.md](AGENTS.md) before changing code.

## Local setup

```sh
pnpm install --frozen-lockfile
pnpm hooks:install
pnpm build
pnpm test
```

Install [Quality CLI 4.0.1](https://github.com/santi020k/quality/releases/tag/v4.0.1) before running the hook installer. `.quality-version` pins that release.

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
