# dsh-wall-plugins

English · [简体中文](README.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A collection of self-developed or forked [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugins on the wall side. Each plugin is an independent npm package with its own `package.json`, lockfile and build scripts. The repository root does **not** use a pnpm/npm workspace, so dependency resolution of different plugins does not interfere; each plugin can be installed, released and tagged independently.

[MIT](./LICENSE) · Node.js ≥ 22 · Compatible with DSH `0.2.2-rc.5` and later (unified initial baseline)

Source code is maintained equally on GitHub and Gitee: [GitHub](https://github.com/sduwall/dsh-wall-plugins) · [Gitee](https://gitee.com/sduwall/dsh-wall-plugins).

## Plugins

| Plugin | npm package | Description | Compatibility |
| --- | --- | --- | --- |
| [dsh-langfuse](./dsh-langfuse) | `@sduwall/dsh-langfuse` | Langfuse LLM observability: one OTel trace tree per session, multi-tenant context (Profile / workspace / clientId), feedback scoring and sub-agent lineage | cordis `^4.1.0`, dsh `>=0.2.2-rc.5 <0.3.0` |
| [dsh-client-info](./dsh-client-info) | `dsh-client-info` | Client info reporting: LOGIN / HEARTBEAT / CLOSE reports to dsh-manager, with a settings panel and event notifications | cordis `^4.1.0`, dsh-settings `>=0.2.2-rc.5 <0.3.0` |
| [dsh-wall-notifier](./dsh-wall-notifier) | `@sduwall/dsh-wall-notifier` | Intranet email/message sending: a Cordis service for other plugins and a registered model tool, with a settings panel and channel self-check | cordis `^4.1.0`, dsh `>=0.2.2-rc.5 <0.3.0` |
| [dsh-wall-settings-bridge](./dsh-wall-settings-bridge) | `@sduwall/dsh-wall-settings-bridge` | **Internal shared package, not a plugin**: loopback validation, JSON send/receive, secret masking, `describe`/`mutate` routing and SSE presence, reused by plugins with settings panels | No plugin entry; baseline unified to `0.2.2-rc.5` with the ecosystem |

`dsh-wall-settings-bridge` has no Cordis entry and is never installed into a profile; it only exists as a dependency of the two plugins above. The `src/settings-bridge.js` of `dsh-client-info` and the `src/ui-server.js` of `dsh-wall-notifier` are thin adapters over it. When adding a plugin with a settings page, reuse it instead of rewriting loopback validation, masking and `revision` reconciliation.

`dsh-client-info` was originally maintained in the `dsh-plugins` monorepo, and `dsh-wall-notifier` in the standalone repository `gitee.com/sduwall/dsh-wall-notifier`. Both were migrated into this repository with `git subtree` (original commit history preserved). `dsh-wall-mcp-manager` remains in its own repository and `dsh-wall-mdb-manager` stays in the `dsh-plugins` monorepo; they can be migrated with `git subtree` later if needed.

## Installation

Plugins are installed into a host profile. `dsh plugin` handles dependencies and automatically appends packages declaring `dsh.bundle` to the profile's bundles layer list. Restart the host for changes to take effect:

```bash
dsh plugin --profile <profile> add @sduwall/dsh-langfuse
dsh plugin --profile <profile> add dsh-client-info
dsh plugin --profile <profile> add @sduwall/dsh-wall-notifier
```

You can also clone locally and install by path: `dsh plugin --profile <profile> add ./dsh-client-info`. Configuration options, compatibility ranges and real-machine verification results are in each plugin's README.

## Directory Conventions

- One plugin per subdirectory; the `name` in `package.json` is the published package name, and `files` contains only runtime artifacts.
- Lockfiles live with each plugin (`dsh-langfuse` uses npm, `dsh-client-info` uses pnpm); the root does not install dependencies uniformly.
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

Run individually:

```bash
cd dsh-langfuse  && npm ci    && npm run check
cd dsh-client-info && npm install && npm test
cd dsh-wall-notifier && npm install && npm run check
cd dsh-wall-settings-bridge && npm test
```

When `dsh-client-info` was migrated, it did not bring the original `node_modules` (the original used a hoisted symlink); install dependencies inside the plugin directory on first use.

**Local resolution of the unpublished shared package**: `dsh-client-info` / `dsh-wall-notifier` declare `"@sduwall/dsh-wall-settings-bridge": "^0.1.1"` in `package.json`. For local development, link it to the sibling subdirectory (an `npm install` / `pnpm install` overwrites the link and it must be rebuilt; before the shared package is published, a direct install fails with 404, and the link is the only viable approach). During this period `npm ci` / `pnpm install --frozen-lockfile` also return 404 — the lockfile does not (and cannot) contain this package. Once `@sduwall/dsh-wall-settings-bridge` is released, run `npm install` / `pnpm install` in each of the two plugins to regenerate the lockfiles.

```powershell
# Windows
New-Item -ItemType Junction -Path dsh-client-info\node_modules\@sduwall\dsh-wall-settings-bridge `
  -Target ..\..\dsh-wall-settings-bridge
```

```bash
# macOS / Linux
ln -s ../../dsh-wall-settings-bridge dsh-client-info/node_modules/@sduwall/dsh-wall-settings-bridge
```

## Adding a Plugin

Create a new subdirectory at the repository root; each plugin maintains its own `package.json` and lockfile. Minimum requirements (complete package metadata, `LICENSE`, `CHANGELOG.md`, `dsh.compatibility`, a runnable `test`) are in [CONTRIBUTING.md](./CONTRIBUTING.en.md).

## Contributing & Security

- Read [CONTRIBUTING.md](./CONTRIBUTING.en.md) before committing: directory conventions, commit format, fork rules and release process.
- Report security issues privately per [SECURITY.md](./SECURITY.en.md); do not paste tokens, webhooks or MAC addresses into issues.

## License

[MIT](./LICENSE). `dsh-langfuse` is forked from `TtTRz/dsh-langfuse` (MIT); its directory-level `LICENSE` retains the upstream attribution. All other plugins are copyrighted by sduwall. The `LICENSE` in each plugin directory is authoritative.

## Remotes & Release

GitHub and Gitee are maintained as equal platforms (`origin` points to Gitee, `github` to GitHub):

```bash
git remote add origin https://gitee.com/sduwall/dsh-wall-plugins.git   # if not added yet
git remote add github git@github.com:sduwall/dsh-wall-plugins.git     # if not added yet
git push origin main
git push github main
```

Releases are per plugin: `cd dsh-<name> && npm version <major|minor|patch> && npm publish`, and tag `dsh-<name>@<version>` for traceability.

**Release order**: publish `@sduwall/dsh-wall-settings-bridge` first, then `dsh-client-info` / `dsh-wall-notifier` which depend on it. When the shared package changes its interface, bump minor and release first, then raise the dependency range in the plugins; internal-only fixes may bump patch.
