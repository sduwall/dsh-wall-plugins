# @sduwall/dsh-wall-settings-bridge

English · [简体中文](README.zh.md)

A shared **settings bridge** toolkit for DSH plugins. It extracts the repetitive boilerplate on the "browser settings panel ⇄ host-process configuration" path so that `dsh-client-info`, `dsh-wall-notifier` and future plugins can reuse it. It is **not** a Cordis plugin, registers no entry point, and only exports functions and constants.

[MIT](./LICENSE) · Node.js ≥ 20

## Problem it solves

Every DSH plugin with a settings panel needs the same set of things: a loopback HTTP route, access restricted to the local machine, optimistic concurrency via `revision`, stripping secret fields such as `apiKey` when values are sent back, and keeping an SSE long connection alive for the lifetime of the settings page. If each plugin writes its own copy, drift appears — "plugin A validates the origin but plugin B does not", inconsistent secret-redaction field lists, and so on. This package consolidates that logic into one tested implementation.

## Exports

Utility functions:

| Export | Purpose |
| --- | --- |
| `isLoopbackRequest(req)` | Whether the request comes from a loopback address (including `::1` and IPv4-mapped addresses); the first gate for settings-page requests |
| `sendJson(res, status, body)` | Uniform JSON response (with `Cache-Control: no-store`) |
| `readJsonBody(req, limit)` | Read the request body; compatible with both async-iteration and `data`/`end` request styles; throws directly when the limit is exceeded |
| `stripEmptySecrets(view, keys)` | Remove empty secret placeholders before a view is returned (used with `DEFAULT_SECRET_KEYS`) |
| `redactSecrets(view, keys)` | Unconditionally redact secret fields, returning only existence markers such as `has<Key>` |
| `locateDescriptor(settings, key)` | Locate a settings descriptor by runtime entry id (0.2.x generation) |
| `toWireView(descriptor, value)` | Descriptor + current value → frontend view (redacted) |
| `createGuard({ getSettings, loopbackOnly, method })` | Compose a guard combining method allowlist + loopback validation + settings availability |
| `createRouteGroup(...)` | Register and clean up a group of routes sharing a prefix |
| `createPresenceHandler({ attach, detach, keepAliveMs, streams, nextId })` | SSE online-connection management (keep-alive timer, unload cleanup, connection count) |
| `registerConfigBridge(ctx, opts)` | Register the full bridge route set; see below |

Constants: `DEFAULT_SECRET_KEYS`, `DEFAULT_BODY_LIMIT`, `SSE_KEEPALIVE_MS`.

## `registerConfigBridge`

```js
registerConfigBridge(ctx, {
  prefix: '/client-info',   // route prefix
  namespace: 'clientInfo',  // event / log namespace
  settingsKey: 'clientInfo',// settings entry key
  probe: true,              // optional: register <prefix>/probe (backend connectivity self-check)
  notifyTest: true,         // optional: register <prefix>/notify-test (notification channel self-check)
  presence: { attach, detach }, // optional: register GET <prefix>/presence (SSE)
})
```

Registered routes:

- `POST <prefix>/describe` → `{ ok, revision, writable, view }`
- `POST <prefix>/mutate` → `{ ops: [{ op: 'set'|'unset', path, value }], expectedRevision }`
  - Only `set` / `unset` ops and single-level `path` are accepted; a mismatched `expectedRevision` returns a conflict instead of silently overwriting
- Optional `POST <prefix>/probe`, `POST <prefix>/notify-test`
- Optional `GET <prefix>/presence` (SSE, kept alive with `SSE_KEEPALIVE_MS`)

All routes accept loopback origins by default; non-loopback requests receive `403 { ok: false, code: 'forbidden' }`.

## Usage

```bash
npm install @sduwall/dsh-wall-settings-bridge
```

Typical plugin-side usage (the `src/settings-bridge.js` of `dsh-client-info` and `src/ui-server.js` of `dsh-wall-notifier` follow this shape):

```js
import { registerConfigBridge, isLoopbackRequest } from '@sduwall/dsh-wall-settings-bridge'

registerConfigBridge(ctx, { prefix: '/client-info', namespace: 'clientInfo', settingsKey: 'clientInfo' })
```

## Local Development

Before this package is published to npm, plugins that depend on it reach it via a local link:

```powershell
# Windows (run inside the plugin directory; points to this package directory)
New-Item -ItemType Junction -Path node_modules\@sduwall\dsh-wall-settings-bridge `
  -Target ..\..\dsh-wall-settings-bridge
```

```bash
# macOS / Linux
ln -s ../../dsh-wall-settings-bridge node_modules/@sduwall/dsh-wall-settings-bridge
```

Run the tests:

```bash
npm test   # node tests/bridge.test.mjs
```

## Versioning & Compatibility

This package has no plugin entry; `dsh.compatibility` only declares that "the calling plugin decides the host version". Changes follow SemVer: a new export is a minor bump; modifying an existing export's signature or default behavior is a major bump.
