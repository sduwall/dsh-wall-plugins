# dsh-wall-plugins

English · [简体中文](README.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A collection of self-developed or forked [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugins on the wall side. Each plugin is an independent npm package with its own `package.json` and build scripts; the repository root installs everything through a pnpm workspace (internal shared package linked locally), while each plugin can still be released and tagged independently.

[MIT](./LICENSE) · Node.js ≥ 22 · Compatible with DSH `0.2.2-rc.5` and later (unified initial baseline)

Source code is maintained equally on GitHub and Gitee: [GitHub](https://github.com/sduwall/dsh-wall-plugins) · [Gitee](https://gitee.com/sduwall/dsh-wall-plugins).

## Plugins

| Plugin | npm package | Description | Compatibility |
| --- | --- | --- | --- |
| [dsh-langfuse](./dsh-langfuse) | `@sduwall/dsh-langfuse` | Langfuse LLM observability: one OTel trace tree per session, multi-tenant context (Profile / workspace / clientId), feedback scoring and sub-agent lineage | cordis `^4.1.0`, dsh `>=0.2.2-rc.5 <0.3.0` |
| [dsh-client-info](./dsh-client-info) | `@sduwall/dsh-client-info` | Client info reporting: LOGIN / HEARTBEAT / CLOSE reports to dsh-manager, with a settings panel and event notifications | cordis `^4.1.0`, dsh-settings `>=0.2.2-rc.5 <0.3.0` |
| [dsh-wall-notifier](./dsh-wall-notifier) | `@sduwall/dsh-wall-notifier` | Intranet email/message sending: a Cordis service for other plugins and a registered model tool, with a settings panel and channel self-check | cordis `^4.1.0`, dsh `>=0.2.2-rc.5 <0.3.0` |
| [dsh-wall-settings-bridge](./dsh-wall-settings-bridge) | `@sduwall/dsh-wall-settings-bridge` | **Internal shared package, not a plugin**: loopback validation, JSON send/receive, secret masking, `describe`/`mutate` routing and SSE presence, reused by plugins with settings panels | No plugin entry; baseline unified to `0.2.2-rc.5` with the ecosystem |

`dsh-wall-settings-bridge` has no Cordis entry and is never installed into a profile; it only exists as a dependency of the two plugins above. The `src/settings-bridge.js` of `dsh-client-info` and the `src/ui-server.js` of `dsh-wall-notifier` are thin adapters over it. When adding a plugin with a settings page, reuse it instead of rewriting loopback validation, masking and `revision` reconciliation.

`dsh-client-info` was originally maintained in the `dsh-plugins` monorepo, and `dsh-wall-notifier` in the standalone repository `gitee.com/sduwall/dsh-wall-notifier`. Both were migrated into this repository with `git subtree` (original commit history preserved). `dsh-wall-mcp-manager` remains in its own repository and `dsh-wall-mdb-manager` stays in the `dsh-plugins` monorepo; they can be migrated with `git subtree` later if needed.

## Installation

Plugins are installed into a host profile. `dsh plugin` handles dependencies and automatically appends packages declaring `dsh.bundle` to the profile's bundles layer list. Restart the host for changes to take effect:

```bash
dsh plugin --profile <profile> add @sduwall/dsh-langfuse
dsh plugin --profile <profile> add @sduwall/dsh-client-info
dsh plugin --profile <profile> add @sduwall/dsh-wall-notifier
```

You can also clone locally and install by path: `dsh plugin --profile <profile> add ./dsh-client-info`. Configuration options, compatibility ranges and real-machine verification results are in each plugin's README.

## Directory Conventions

- One plugin per subdirectory; the `name` in `package.json` is the published package name, and `files` contains only runtime artifacts.
- The package manager is unified to **pnpm 11**; dependencies are installed once at the repository root, with a single root `pnpm-lock.yaml`.
- `dsh.compatibility` records host versions verified on real machines; re-verify after upgrading the host.
- `dist/`, `node_modules/`, `*.tgz` and `.env` are never committed (see `.gitignore`).

## Local Verification

```bash
node scripts/check-all.mjs                 # Run each plugin's check/test
node scripts/check-all.mjs dsh-client-info # Run only one plugin
```

Real-machine compatibility verification (install every published version in the declared `dsh.compatibility` range into a cache, then import and probe the contract):

```bash
# Default cache: dsh-check-env/ in this repo; reuse an existing cache across repos
DSH_CHECK_ENV_DIR=/path/to/dsh-check-env node scripts/verify-dsh-env.mjs
node scripts/verify-dsh-env.mjs --all      # Ignore state.json and re-verify everything
node scripts/verify-dsh-env.mjs --json     # Machine-readable output for CI/docs
```

```powershell
# Windows
$env:DSH_CHECK_ENV_DIR="D:\cache\dsh-check-env"; node scripts\verify-dsh-env.mjs
```

Exit code `0` = every installable version in the declared range is compatible; `1` = a version has a contract incompatibility; `2` = network/environment error. Versions whose upstream release is incomplete (missing dependencies in the registry, cannot be installed) are listed separately as `UNAVAILABLE`; they do not count as incompatible, but must not be marked verified.

**Baseline policy**: the `baselineDsh` of all plugins is unified to `0.2.2-rc.5` (this version locks cordis `~4.1.0`, cordis-plugin-loader `~1.1.0`, dsh-settings and all `dsh-*` packages to `0.2.2-rc.5`, and schemastery `~3.19.0`). For versions higher than the baseline, run the verifier first; only after it passes may you add the version to the corresponding `verifiedDshVersions` in `package.json` — do not hand-write "verified".

Run individually (install the workspace once at the root, then filter by package):

```bash
pnpm install                                   # install every package at the root (shared package linked locally)
pnpm --filter dsh-langfuse run check
pnpm --filter dsh-client-info test
pnpm --filter dsh-wall-notifier run check
pnpm --filter dsh-wall-settings-bridge test
```

**Shared package resolution and release prerequisite**: `dsh-client-info` / `dsh-wall-notifier` declare
`"@sduwall/dsh-wall-settings-bridge": "workspace:^"` in `package.json`. Inside this repo pnpm workspace links it
automatically to the `dsh-wall-settings-bridge/` subdirectory; no manual Junction/symlink is needed. `workspace:^`
only applies during in-repo development and CI install; on `pnpm publish` pnpm rewrites it to an actual semver range
(e.g. `^0.1.2`). When a downstream `dsh plugin add` installs the plugin via pnpm, its `dependencies` are downloaded
automatically — therefore **bridge must be published to the same registry as the plugins**, or the downstream cannot
resolve it. See "Remotes & Release" at the end for the publish order.

## Adding a Plugin

Create a new subdirectory at the repository root; each plugin maintains its own `package.json` (the lockfile is generated by the root workspace). Minimum requirements (complete package metadata, `LICENSE`, `CHANGELOG.md`, `dsh.compatibility`, a runnable `test`) are in [CONTRIBUTING.md](./CONTRIBUTING.en.md).

## Contributing & Security

- Read [CONTRIBUTING.md](./CONTRIBUTING.en.md) before committing: directory conventions, commit format, fork rules and release process.
- Community norms are described in [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.en.md).
- Report security issues privately per [SECURITY.md](./SECURITY.en.md); do not paste tokens, webhooks or MAC addresses into issues.

## License

[MIT](./LICENSE). `dsh-langfuse` is forked from `TtTRz/dsh-langfuse` (MIT); its directory-level `LICENSE` retains the upstream attribution. All other plugins are copyrighted by sduwall. The `LICENSE` in each plugin directory is authoritative.

Runtime/build dependencies, versions, purposes and licenses (including attribution for the `@deepseek-ai/*` SDK) are listed in [DEPENDENCIES.md](./DEPENDENCIES.md) (currently in Chinese).

## Remotes & Release

GitHub and Gitee are maintained as equal platforms (`origin` points to Gitee, `github` to GitHub):

```bash
git remote add origin https://gitee.com/sduwall/dsh-wall-plugins.git   # if not added yet
git remote add github git@github.com:sduwall/dsh-wall-plugins.git     # if not added yet
git push origin main
git push github main
```

Releases are per plugin: `cd dsh-<name> && pnpm version <major|minor|patch> && pnpm publish`, and tag `dsh-<name>@<version>` for traceability.

**Release order**: publish `@sduwall/dsh-wall-settings-bridge` first, then `@sduwall/dsh-client-info` / `@sduwall/dsh-wall-notifier` which depend on it. When the shared package changes its interface, bump minor and release first, then raise the dependency range in the plugins; internal-only fixes may bump patch.
