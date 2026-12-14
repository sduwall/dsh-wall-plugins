# Contributing Guide

This repository is a collection of DSH plugins on the wall side: one npm package per subdirectory, each installed and released independently.

## Environment

- Node.js 22 (`.nvmrc`); `dsh-langfuse` requires host ≥ 22.19
- Install dependencies per plugin using its own lockfile: `dsh-langfuse` uses npm, `dsh-client-info` uses pnpm
- It is recommended to install an upstream `dsh` host for real-machine plugin loading verification

## Adding a Plugin

1. Create `dsh-<name>/` at the repository root and initialize `package.json` and a lockfile.
2. `package.json` must at least contain:
   - `name` / `version` / `description` / `license`
   - `author` / `homepage` / `bugs`
   - `repository`: `url` pointing to this repository and `directory` pointing to the subdirectory
   - `keywords`, `engines`, `files` (runtime artifacts only)
   - `publishConfig.access = "public"`
   - `dsh.bundle.patch` (or `dsh.client`) and `dsh.compatibility` (host versions verified on real machines)
   - a `test` script (called by both CI and local verification)
3. Add `README.md`, `CHANGELOG.md` ([Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format) and `LICENSE`.
4. Add a row to the plugin table in the root `README.md`.

## Code & Documentation

- Text uses LF and UTF-8; indentation is 2 spaces (see `.editorconfig`).
- Plugins must not `import` each other; cross-plugin capabilities go through Cordis services (`ctx.get(...)` lazily, not in `inject`, to avoid hard dependencies).
- Document settings pages, routes and bridge interfaces in the plugin README, not only in commit messages.

## Commits

Use Conventional Commits: `feat:` / `fix:` / `docs:` / `refactor:` / `chore:` / `test:`. One commit does one thing; changes affecting versions or compatibility must also update the corresponding plugin's `CHANGELOG.md`.

Before committing, run at least:

```bash
node scripts/check-all.mjs <plugin-directory-name>
```

## Forking Third-party Plugins

- Retain the upstream `LICENSE` and copyright notice; you may append your own modification year.
- At the top of the README state which repository/version it was forked from, what changed, and which host version it was adapted to.
- Use the `@sduwall/` scope for package names to avoid colliding with upstream.

## Release

```bash
cd dsh-<name>
npm version <major|minor|patch>   # also update CHANGELOG
npm publish
git tag dsh-<name>@<version> && git push --tags
```

Before release, verify loading and settings read/write on a real host; the versions recorded in `dsh.compatibility` should be the ones actually verified.

**Compatibility baseline**: the `baselineDsh` of all four packages is unified to `0.2.2-rc.5`, and the `dsh` range is `>=0.2.2-rc.5 <0.3.0`. To add a higher host version to the supported range, first run the root real-machine verifier `node scripts/verify-dsh-env.mjs` (real npm install + import + contract probe; cache in `dsh-check-env/`, reusable via `DSH_CHECK_ENV_DIR`), and only after it passes add the version to `verifiedDshVersions`. A version reported as `UNAVAILABLE` by the verifier has an incomplete upstream release and must not be treated as verified.
