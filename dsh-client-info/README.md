# dsh-client-info

English · [简体中文](README.zh.md)

A DSH (DeepSeek Harness) plugin that reports client information to the **dsh-manager** server during the client session lifecycle, integrating with its three-stage reporting API (LOGIN / HEARTBEAT / CLOSE).

- **Plugin type**: Cordis Bundle (npm package)
- **Dependencies**: `@deepseek-ai/cordis`, `@deepseek-ai/dsh-settings` (peer, provided by the DSH runtime), `@deepseek-ai/schemastery`
- **Runtime**: Node.js ≥ 20 (Node ≥ 22 bundled with DSH)
- **Hard service dependency**: `timer` (`inject: ['timer']`, provided by the `dsh-base` bundle)
- **Optional services**: `settings` (change configuration at runtime with hot reload; without it the plugin works with bundle-layer config), `dshHomePath` (locate the fallback clientId persistence directory; falls back to `~/.dsh` when absent), `dshWallNotifier` (event-notification sending provided by the `dsh-wall-notifier` plugin; when absent, notifications are simply skipped while reporting continues)

## Server Contract

It integrates with `dsh-manager-backend`; the source of truth is the backend (`ReportController` / `ReportRequest` / `OidcTokenVerifier`):

```
POST /api/v1/client/session/report
Content-Type: application/json;charset=UTF-8
Authorization: Bearer <OIDC access_token>
```

Three hard constraints that **must** be followed; violating them is rejected directly by the backend:

1. **Authentication uses an OIDC access_token** via `Authorization: Bearer <access_token>`, verified by the backend `OidcTokenVerifier` (RS256 + JWKS signature check, `iss`/`aud`/`exp`/`sub` validated). There is no static shared token. In a CLI/headless context the plugin performs a password grant (`/password_login` + PKCE) to obtain the token, then rotates it with a `refresh_token`; the account/password is never persisted, only the refresh_token is kept on disk. A missing/expired or unverifiable token returns `40101`.
2. **`clientId` must be a hardware MAC address** (backend `MacUtils`), accepting `AA:BB:CC:DD:EE:FF` / `AA-BB-CC-DD-EE-FF` / `AABBCCDDEEFF`. Any other form (e.g. a UUID) returns `40001`.
3. **`apiKey` is not an authentication credential**; it is only an audit field in the request body (persisted for traceability) and may be left empty.

Responses are always `HTTP 200` + `{ code, message, data }`; business results are determined solely by `code`:

| code | Meaning | Plugin behavior |
| --- | --- | --- |
| `0` | Success | Normal |
| `40001` | Parameter validation failed | **No retry**; WARN and prompt to check MAC / userIp / clientVersion |
| `40101` | Authentication failed | **No retry**; WARN and prompt to check OIDC `issuer`/`clientId`/`username`/`password` or an expired/refresh-failed token |
| `40401` | Session does not exist | Automatically resend one LOGIN to rebuild the session, then retry this report |
| `40402` | Model does not exist | Unrelated to the reporting path (model management API); included only in the constant table |
| `50001` | Internal server error | Exponential-backoff retry (default 3 attempts) |

Required fields per report type (backend dispatch layer + each handler validation):

| Report type | Trigger | Required fields |
| --- | --- | --- |
| `LOGIN` | Plugin activation (DSH start/login) | `reportType`, `clientId` (MAC), `loginTime`, `reportTime`, `userIp`, `clientVersion` |
| `HEARTBEAT` | Periodic heartbeat (default 5 minutes) | Common four fields + `clientVersion` |
| `CLOSE` | Plugin unload (normal DSH shutdown) | Common four fields + `closeTime` |

### Online Duration

The backend now computes online duration **server-side** (`client.report.online-duration-source` defaults to `SERVER`): for LOGIN/HEARTBEAT it uses `reportTime - loginTime`; for CLOSE it uses `closeTime - loginTime`; the heartbeat-timeout fallback uses `lastHeartbeatTime - loginTime`. Therefore `onlineDuration` is an **optional field** for the client; in the default mode the reported value is ignored. It is used only when the backend switches to `CLIENT`. Reporting a **negative** value still yields `40001`, so the plugin always computes a non-negative result.

The plugin controls the field with `reportOnlineDuration` (default `true`): when enabled it reports the real computed value; when disabled it always reports `0`.

Time fields use the `Asia/Shanghai` timezone in `yyyy-MM-dd HH:mm:ss` (aligned with the backend `@JsonFormat`). `clientId + loginTime` is the session unique key (backend `uk_client_login`), so `loginTime` stays fixed for the lifetime of a session.

### Field Length and Truncation

Per the backend table schema (`sql/20260820/tables.sql`), values are truncated on the client before sending to avoid MySQL errors or silent truncation: `clientId` 64, `apiKey` 128, `userId` 64, `userName` 128, `department` 128, `tenantId` 64, `userIp` 45, `clientVersion` 32 characters; `exceptionInfo` is truncated to 8KB by UTF-8 bytes (without splitting a multibyte character).

### clientId Resolution Order

1. An explicit `clientId` configured by the user (an invalid MAC warns but is **not silently rewritten**, making configuration errors easy to spot);
2. The MAC of the local non-loopback IPv4 network interface — the interface's IP is also used as `userIp` so the two stay semantically consistent;
3. When no usable MAC can be detected (no network interface, all-zero MAC, etc.), generate a **locally-administered pseudo-MAC** and persist it to `$DSH_HOME/dsh-client-info.json` so it stays stable across restarts.

Real MACs are **not persisted** (they are already stable); only the fallback pseudo-MAC needs persistence.

## Reliability Design

### Not Blocking the Host Lifecycle

LOGIN is deliberately **not** awaited by `apply`: the return value of `apply` determines when the Cordis fiber is considered activated, and waiting on a network round-trip here (including retry backoff) would block the entire DSH startup for `requestTimeout × maxAttempts` when the server is unreachable. The plugin keeps the promise and only awaits it before reporting CLOSE on unload, ensuring the backend creates the session before receiving the close event (avoiding CLOSE hitting `40401`). All report failures are swallowed inside `ReportClient.send` and degraded to WARN; they never cause plugin load failure.

### Retries and Session Self-Healing

- Network errors, timeouts, non-2xx HTTP and `50001` are retried with exponential backoff (`retryBaseDelay × 2^(n-1)`).
- `40001` / `40101` mean the request itself is invalid; retrying is pointless, so it fails immediately with actionable guidance.
- On `40401` for HEARTBEAT / CLOSE, a LOGIN is resent to rebuild the session and the report is retried. The backend enables `client.report.tolerant-heartbeat-before-login` by default (auto-rebuild on heartbeat), but this switch **can be turned off**; in that case client-side self-healing is the only guarantee that session data is not lost.
- LOGIN itself does not recursively resend on `40401`, avoiding an infinite loop.

### CLOSE Platform Boundary (Windows)

`CLOSE` depends on the Cordis unload callback, while process-level DSH shutdown is hooked to `SIGTERM` / `SIGINT` handlers. On **Windows `SIGTERM` cannot be caught**: when the process is killed by `taskkill` / Task Manager it disappears immediately and the handlers do not run, so `CLOSE` is not sent (verified on a real machine; this is a platform limitation, not a plugin defect).

- `CLOSE` is sent normally: plugin deactivation/reload (HMR, patch changes), in-process DSH shutdown.
- `CLOSE` is not sent: forced process termination on Windows, crash, power loss.

These cases are covered by the server-side heartbeat timeout (`client.report.timeout-threshold`, default 15 minutes) which marks the session TIMEOUT. So do **not** treat CLOSE as the only signal of session end; the server must retain the timeout fallback.

### Session Lifecycle: Host Process vs Browser Window

When CLOSE is triggered depends on `sessionScope`:

- **`host` (default)**: the session follows the DSH **host process**. As long as the process is alive the session exists; CLOSE is reported when the host exits or the plugin is unloaded. This is the most robust semantics and also works for **headless / command-line deployments without a GUI** — in that environment no one ever opens a browser, and a window-following default would mean sessions never start.
- **`window`**: the session follows the **browser page window**. Opening a DSH page tab sends LOGIN and starts heartbeats; **closing that tab reports CLOSE and stops heartbeats**; reopening the page sends LOGIN again.

> Browser-based DSH (GUI running in a browser) usually wants `window` semantics: closing the tab means the user left, so a CLOSE should be sent. This is entirely separate from "whether each chat message is sent" — `window` mode only controls session-level LOGIN/CLOSE timing and does not affect event-notification toggles.

**Why an SSE long connection is used to sense the window instead of the browser actively reporting:**

The browser `beforeunload` + `sendBeacon` approach simply does not fire in these scenarios: crash, forced kill, network loss, system sleep. Yet these are exactly the moments when "user went offline" must be determined correctly. Instead, this plugin maintains an SSE long connection **on the host side** (`GET /api/dsh-client-info/presence`) to sense window liveness; the connection is kept alive at the TCP layer, and no matter how a tab disappears, the host-side response stream `close` event fires, driving offline detection. The browser bundle establishes the connection on load and does not depend on the user opening the settings page.

To absorb "page refresh = disconnect then reconnect", `window` mode includes a grace period (`windowGraceSec`, default 10 seconds): after the last page closes it does not immediately judge offline; if a new connection arrives within the grace period the offline decision is cancelled, so pressing F5 does not produce a spurious CLOSE/LOGIN pair. Closing one tab in a multi-tab setup is also not offline (reference count > 0 means still online).

In the settings UI "Report parameters" tab you can switch `session lifecycle follows` and `window grace period (seconds)`; changes take effect immediately without restart.

## Runtime Configuration (Recommended)

The plugin registers the `dsh-client-info` namespace through DSH's `settings` service, so **all configuration items such as `serverUrl` / OIDC credentials can be changed at runtime and take effect immediately without restarting DSH**.

Edit `$DSH_HOME/settings.yaml` (default `~/.dsh/settings.yaml`):

```yaml
dsh-client-info:
  serverUrl: http://your-dsh-manager:8080
  oidc:
    issuer: http://127.0.0.1:9000
    clientId: wall-harness-desk
    username: deskuser
    password: '********'
  userName: zhangsan
  department: R&D
  heartbeatInterval: 300
```

After saving, `dsh-settings-file` watches the document and hot-publishes it; the plugin then applies the new configuration:

- **Changes to `enabled` / `serverUrl` / `oidc` / `clientId` / `heartbeatInterval`**: these determine session identity and cadence, so the plugin **CLOSEs the old session before LOGINing a new one**, ensuring no permanently-online stale record remains on the server.
- **Changes to other fields** (user info, `requestTimeout`, `maxAttempts`, `retryBaseDelay`, `reportOnClose`, `reportOnlineDuration`): **hot-updated in place without changing the session**, so changing a name does not create an extra session on the server.

Configuration is resolved in three layers (later overrides earlier): Schema defaults → cordis bundle layer (`cordis.patch.yml`) → user layer (`settings.yaml`). The bundle layer is therefore suitable for deployment-level defaults, while the user layer is for addresses and credentials that may change at any time. Writes to the user layer go through the same `Config` Schema validation: an invalid value (e.g. `heartbeatInterval: 1`) is rejected and the previous valid value is retained, so the plugin does not crash.

> **You can also change it in the settings UI.** The plugin provides a dedicated "Settings → Client reporting" page (a self-built loopback config bridge; see "Settings UI" below), so editing `settings.yaml` manually is not required. DSH's official "plugin configuration" page only renders namespaces in the `WEB_SETTINGS_NAMESPACES` allowlist hardcoded in `dsh-host-apiproxy`; a plugin outside the repository cannot be added directly, so this plugin uses a self-built route bridge (the same approach as community DSH plugins) and performs the same Schema validation and hot reload inside the settings page.

## Settings UI

The plugin registers a `settings.section` top-level page "Client reporting", with an entry in the DSH settings panel side navigation (after "Models" and "Agent presets"). The UI is rendered by the browser bundle (`lib/client.js`) and reads/writes configuration through a host-side self-built loopback config bridge:

- Route prefix `/api/dsh-client-info` (`describe` / `mutate` / `probe` / `notify-test`, plus the SSE long connection `GET /presence` for window liveness in `window` mode), accepting only local loopback origins (`127.0.0.1` / `::1`); even on a deployment bound to `0.0.0.0`, the credentials are not exposed to the LAN.
- **Credentials never leave the machine**: `oidc.password` / `apiKey` use `role('secret')`; `describe` only returns "configured / not configured", and the plaintext is used inside the host process only for reporting. Only the OIDC refresh_token is persisted on disk (never the account password).
- Writes are field-level `set` / `unset` with an `revision` optimistic lock, so concurrent edits from the file and the UI do not overwrite each other; validation failures and revision conflicts return `ok:false`, and the UI keeps the draft for correction.
- "Test connection" uses the **saved** configuration to perform one real LOGIN from the host, returning the backend business code verbatim to the UI (only one attempt, no retry backoff).
- The "overridden" badge indicates that a field comes from the user layer rather than a deployment default; clearing a text box and saving issues `unset`, falling back to the bundle layer.

After saving, the same hot-reload path as `settings.yaml` applies: changing session-key fields such as `serverUrl` / `oidc` CLOSEs then LOGINs, while changing user info updates in place without creating a new session.

> Limitation: the settings UI relies on the local browser accessing the DSH web service (loopback validation). When accessing the GUI remotely, configuration cannot be saved; use `$DSH_HOME/settings.yaml` instead.

### Coexistence with the Wall Harness Desk Client (Important)

`wall-deepseek-harness-desk` (branded Wall Harness Desk) **ships the same session reporting**: LOGIN on startup, HEARTBEAT every 300 seconds, CLOSE on exit, with the same fields as this plugin (`clientId` is the local MAC). So when both "the client + this plugin" run on the same machine, the console receives two online sessions (same `clientId`, different `loginTime`), inflating the online count and causing offline-detection conflicts.

**Only one reporting path is allowed per backend; the plugin enforces mutual exclusion:** on startup (and the first heartbeat) it reads the client's `cloud.json` (only the two fields `baseUrl` and `sessionReportEnabled`, never credentials), and the decision is:

| Condition | Result |
| --- | --- |
| Cannot read client config (not installed / never run) | Report normally |
| Client session reporting is disabled | Report normally |
| Client points to a different backend | Report normally (a different ledger is written) |
| Same backend + client session reporting enabled | **Pause reporting**, with a blocking red notice in the settings page |
| Client config parsing fails | Report normally (fail-open; do not stop just because a new config version cannot be parsed) |

When blocked, no LOGIN/heartbeat/failure notification is sent (this is a configuration conflict, not a fault); only a WARN is logged, and a red banner at the top of the settings page shows the client config file path, the conflicting backend address and two-step instructions. After the user turns off "Report online sessions" in the client's "Settings → Cloud", clicking **"Re-detect"** in the banner (`POST /api/dsh-client-info/coexist-retry`) establishes the session immediately without restarting DSH. If the client is opened for reporting while the plugin runs, the next heartbeat (up to 5 minutes) or the next time the settings page is opened detects and automatically converges to offline.

> The client-side switch is called "Report online sessions" and is independent of "Send anonymous usage telemetry" (`telemetry_enabled`, via `/api/v1/track`): turning off session reporting does not affect analytics.

Conversely, if only the client is used and this plugin is not installed, this switch does not need to be touched — keep just one of the two implementations. The client `cloud.json` locations: Windows `%APPDATA%\com.sduwall.wall-deepseek-harness-desk\cloud.json`, macOS `~/Library/Application Support/com.sduwall.wall-deepseek-harness-desk/cloud.json`, Linux `$XDG_DATA_HOME/com.sduwall.wall-deepseek-harness-desk/cloud.json`.

## Event Notifications

Beyond reporting, the plugin can send email or messages on lifecycle events (online / heartbeat / offline / report failure).

**The sending capability itself is not implemented here**; it calls the Cordis service `ctx.dshWallNotifier.sendMail / sendMessage` registered by the `dsh-wall-notifier` plugin — email and message channels (SMTP, custom HTTP endpoints, WeCom / DingTalk / Feishu group bots) are all configured there. This plugin only decides "when to send, to whom, and what to send". This is a typical inter-plugin communication pattern: Cordis services are the only communication channel between plugins; MCP tools are registered only into `ctx.tools` and are not accessible to other plugins.

```
dsh-client-info  ──ctx.dshWallNotifier.sendMail──▶  dsh-wall-notifier  ──▶ SMTP / HTTP / group bots
```

### Three Layers

| Layer | Location | Responsibility |
| --- | --- | --- |
| Channel and credentials | dsh-wall-notifier settings | SMTP account, webhook URLs, recipient allowlist |
| Trigger conditions | "Event notifications" section of this plugin's settings page | Which events send, via which channel, to whom, cooldown |
| Event source | This plugin's reporting path | Success and failure of LOGIN / HEARTBEAT / CLOSE |

### Events

| Event | Trigger | Default |
| --- | --- | --- |
| `login` | LOGIN report succeeded (session established) | On |
| `heartbeat` | HEARTBEAT report succeeded | **Off** (one email every 5 minutes would be spam) |
| `close` | CLOSE report succeeded (normal DSH shutdown / plugin reload / closing the page window in `window` mode) | On |
| `failure` | Any report failure (including missing `serverUrl`/OIDC credentials) | On |

### Switches and Rate Limiting

- **`notify.enabled` is the master switch, default `false`.** When off, nothing is sent and the reporting path is unaffected. Sending is an **irreversible external side effect**; sending mail as soon as the plugin is installed is unacceptable.
- **Consecutive-failure threshold** (`failureStreak`, default 2): a single network blip should not send an email, as recipients quickly ignore alerts. Only after **consecutive** failures reach the threshold is the first alert sent; the counter resets on success.
- **Same-event cooldown** (`minIntervalSec`, default 300 seconds): minimum interval between two notifications of the same event, timed per event; `0` means no throttling. Both heartbeats and failures are protected by it.
- **Empty recipients**: when `to` is empty, it is not passed and `defaultRecipients` of dsh-wall-notifier is used as a fallback, keeping addresses centralized; if provided, it overrides.

Failures only leave a WARN in the log: notifications are a side channel; being unable to send does not affect reporting or block DSH shutdown.

### Optional Dependency

When dsh-wall-notifier is not installed, the plugin reports normally but sends no notifications (it does not fail to load). It is **not** written into `inject` — that would turn an optional dependency into a hard one. The service reference is read lazily on every send via `ctx.get('dshWallNotifier')`: cordis revokes the injected sub-fiber earlier than the plugin's own unload callback, so caching the reference at integration time would clear the offline notification (the one that matters most) before it is sent.

> **Recipient-allowlist boundary**: the `policy` (`allowedTargets` / `allowedDomains` / `allowExternal`) of dsh-wall-notifier only applies to the tools it registers for the **model**; when called via a service between plugins, the caller is responsible. This plugin's recipients are deployment configuration filled in by an administrator on the settings page, not model input, so no second validation is performed.

### Verifying in the Settings UI

The **"Send test notification"** button at the bottom of the "Event notifications" section actually sends one message with the current configuration. It is an explicit user click, so it is not constrained by the master switch (otherwise the channel could not be verified); automatic events are strictly constrained by the switch and cooldown. The result is initiated by the host and returned as a business conclusion; credentials never pass through the browser.

## Installation

```bash
dsh plugin --profile <profile> add ./dsh-client-info
```

`dsh plugin` forwards to pnpm and, after a successful install, automatically appends dependencies declaring `dsh.bundle` to the `dsh.profile.bundles` layer list.

The factory defaults for `serverUrl` / OIDC credentials are empty; the plugin then loads normally but only prints a WARN and skips all reporting, so installation itself produces no outbound requests and does not slow startup.

### Dependency Version Compatibility (Verified on Real Machines)

The host must provide `cordis` and `@deepseek-ai/dsh-settings`:

| Dependency | Declared range | Notes |
| --- | --- | --- |
| `@deepseek-ai/dsh` (host) | `>=0.2.2-rc.5 <0.3.0` | Baseline `0.2.2-rc.5`; higher versions require real-machine verification before registration |
| `@deepseek-ai/cordis` | `^4.1.0` | Baseline locked to `~4.1.0`; verified 4.1.0 / 4.2.0-alpha.1~3 |
| `@deepseek-ai/dsh-settings` | `>=0.2.2-rc.5 <0.3.0` | Verified 0.2.2-rc.5 / 0.2.3-alpha.1~3, all `volatile-config` generation with consistent contracts |

`0.2.2-rc.5` is the **unified initial baseline** (that version locks cordis `~4.1.0`, cordis-plugin-loader `~1.1.0`, dsh-settings and all `@deepseek-ai/dsh-*` to `0.2.2-rc.5`, and schemastery `~3.19.0`). The `verifiedDshVersions` in `package.json` **only records host versions that have undergone plugin-level real-machine verification**; currently only the baseline itself. The verifier separately performs contract probing for every published version within the peer range; the two are not the same thing.

The repository ships a shared verifier that really `npm install`s every published version in the declared range into a cache directory, imports it and checks contract fingerprints (a full run on 2026-12-05 covered 8 packages / 32 versions):

```bash
node scripts/verify-dsh-env.mjs            # incremental, hits the dsh-check-env/ cache
node scripts/verify-dsh-env.mjs --all      # ignore cache and re-verify everything
# Reuse an existing cache from another repository
DSH_CHECK_ENV_DIR=/path/to/dsh-check-env node scripts/verify-dsh-env.mjs
```

`dsh-check-env/` is the verification cache, already in `.gitignore` and not committed. When the host is upgraded above the baseline: run the command above until green, then add that version to `verifiedDshVersions` — do not hand-write "verified".

## Configuration

| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Master switch |
| `serverUrl` | `''` | Server address without path, e.g. `http://localhost:8080`; **empty skips all reporting** |
| `oidc.issuer` | `http://127.0.0.1:9000` | OIDC IdP issuer; discovery is fetched from `<issuer>/.well-known/openid-configuration` |
| `oidc.clientId` | `wall-harness-desk` | Registered public client ID (PKCE public client, no secret) |
| `oidc.username` | `''` | Account used for the password grant (headless/CLI login); **empty skips all reporting** |
| `oidc.password` | `''` | Account password (`role('secret')`, never persisted; only the refresh_token is kept on disk) |
| `apiKey` | `''` | API key carried with reports; **audit-only, not used for auth**, may be empty |
| `clientId` | `''` | Unique client identifier, **must be a MAC address**; empty auto-detects the local NIC MAC |
| `userId` / `userName` / `department` / `tenantId` | `''` | User/organization info carried with reports |
| `clientVersion` | `''` | Client version; empty uses the plugin version |
| `heartbeatInterval` | `300` | Heartbeat interval in seconds (≥10); align with backend `client.report.heartbeat-interval` |
| `requestTimeout` | `5000` | Per-report timeout in milliseconds |
| `maxAttempts` | `3` | Maximum attempts per report (including the first, 1–10) |
| `retryBaseDelay` | `1000` | Base retry backoff in milliseconds (exponential) |
| `reportOnClose` | `true` | Report CLOSE on plugin unload |
| `reportOnlineDuration` | `true` | Whether to report the real online duration; when `false`, `onlineDuration` is fixed to `0` (the backend computes it by default and ignores this value) |
| `sessionScope` | `host` | Session lifecycle target: `host` follows the host process (CLOSE on process exit/plugin reload; compatible with headless CLI deployments); `window` follows the browser page — **closing the DSH page tab is treated as the user leaving, reporting CLOSE and stopping heartbeats; reopening the page LOGINs again**. For browser-based DSH, choose `window` so "close tab = user offline" |
| `windowGraceSec` | `10` | In `sessionScope=window`, seconds to wait after the last page closes before judging offline (1–600). Prevents a page refresh (SSE disconnect/reconnect) from being misjudged as offline |
| `notify.enabled` | `false` | Master switch for event notifications; **when off, nothing is sent** |
| `notify.events.*` | see table | Per-event switches for `login` / `heartbeat` / `close` / `failure` |
| `notify.channel` | `mail` | `mail` email / `im` message / `both` |
| `notify.failureStreak` | `2` | Consecutive failures before the first failure alert (≥1) |
| `notify.minIntervalSec` | `300` | Minimum interval between two notifications of the same event in seconds; `0` disables throttling |
| `notify.subjectPrefix` | `[DSH]` | Email/message subject prefix |
| `notify.mail.to` / `notify.im.to` | `[]` | Recipients; **empty falls back to dsh-wall-notifier's `defaultRecipients`** |

For deployment-level defaults, write them into the profile's own `cordis.patch.yml`
(`$DSH_HOME/profiles/<profile>/cordis.patch.yml`) rather than the package's `cordis.patch.yml`
(the latter belongs to the npm package and is overwritten on upgrade). The profile layer is applied after the bundle layer, so override by `id`.
**Addresses and credentials that may change at any time are best placed in `settings.yaml` (see "Runtime Configuration" above); changes take effect immediately.**

```yaml
- id: dsh-client-info
  config:
    enabled: true
    serverUrl: http://your-dsh-manager:8080
    oidc:
      issuer: http://127.0.0.1:9000
      clientId: wall-harness-desk
      username: deskuser
      password: '********'
    apiKey: ak-prod-001             # optional, audit only
    userId: u1001
    userName: zhangsan
    department: R&D
    tenantId: t_001
    heartbeatInterval: 300
    requestTimeout: 5000
    maxAttempts: 3
    retryBaseDelay: 1000
    reportOnClose: true
    reportOnlineDuration: true
    notify:
      enabled: false          # off by default; enable in the settings page, no edit here needed
      events:
        login: true
        heartbeat: false
        close: true
        failure: true
      channel: mail           # mail / im / both
      failureStreak: 2
      minIntervalSec: 300
      subjectPrefix: '[DSH]'
      mail: { to: [ops@example.com] }
      im: { to: [] }          # may be empty under group-bot channels
```

> Note: a patch **entirely replaces** the `config` of the matched entry, so when overriding, write all keys that should be present.

## Development and Testing

```bash
pnpm test
# equivalent to
node tests/report-client.test.mjs && node tests/oidc-client.test.mjs \
  && node tests/notify.test.mjs && node tests/settings-bridge.test.mjs \
  && node tests/desk-coexist.test.mjs && node tests/client-bundle.test.mjs \
  && node tests/client-render.test.mjs && node tests/lifecycle.smoke.mjs
```

Tests run files directly (avoiding subprocess limits of `node --test` in restricted sandboxes).
Locally, `@deepseek-ai/cordis`, `@deepseek-ai/cordis-plugin-timer`, `@deepseek-ai/dsh-home-paths`,
`@deepseek-ai/schemastery` and `@deepseek-ai/dsh-host-webserver` must be resolvable (you can junction the
`node_modules/@deepseek-ai` directory to the runtime bundled with the DSH installation).

Test intent:

- **Unit tests**: payload construction, MAC validation (cross-checked against the equivalent regex of the backend `MacUtils`), column width and 8KB truncation, retry and `40401` self-healing, timeout abort.
- **Config-bridge tests**: credential redaction (secret plaintext is never returned), loopback-origin restriction, ops allowlist, revision-conflict rejection, and read-only storage / Schema constraints enforced on the bridge.
- **Client bundle tests**: execute the browser bundle in a VM sandbox, verifying the `__ModuleLoader__` handshake id, `inject` (a missing `slots` causes the bundle to FAIL at real runtime) and `settings.section` slot registration. It only checks the handshake and export contract, not component functions.
- **Client render tests**: use a minimal React (~100 lines) to actually render `ClientInfoSection` and `NotifyPanel`, and **enforce that the number of Hooks across two renders of the same component is identical** — the React #310 / #300 rule. The direct reason: `useState` was once written after two early `return`s (`loading` / `unavailable`); the full suite stayed green, but the user opened the settings page to a blank white screen (slot entry crashed). Cases cover the loading→ready transition, switching among three tabs, draft retention across tabs, and degraded rendering when the config bridge is unavailable.
- **Event-notification tests**: no send when the master switch is off, no send for unchecked events, consecutive-failure threshold, same-event cooldown, channel selection, omitting `to` when recipients are empty, and degrading to WARN when the send implementation throws. The "do not send" branches are deliberately covered: spam is more annoying than missing a notification, and "state must still advance when not sending" is a prerequisite for thresholds and cooldown to work.
- **Lifecycle smoke tests** (including notification integration): drive the plugin in a **real Cordis context**, with a mock OIDC IdP (discovery / password login / token exchange) and a mock server replicating the backend Bearer validation, MAC validation and per-type required-field validation. Hand-written mock `ctx` is deliberately avoided — mocks would provide properties such as `ctx.baseDir` and `ctx.setInterval` that DSH does not expose, masking fatal failures such as the plugin failing to load directly at runtime. One case specifically asserts that activation time is not slowed when the server is unreachable. The notification part `provide`s a fake `dshWallNotifier` service to verify the inter-plugin service channel is wired correctly — service name, call signature, event timing, and that reporting works normally when the plugin is not installed.

## Directory Structure

```
dsh-client-info/
├── package.json          # Plugin package declaration (dsh.bundle.patch → cordis.patch.yml, dsh.client → browser bundle)
├── cordis.patch.yml      # Bundle config entry (plugin entry and default config; inert at factory)
├── lib/
│   └── client.js         # Browser bundle: "Client reporting" settings page with three tabs (basic / reporting params / notifications)
├── src/
│   ├── index.js          # Cordis plugin entry: Config Schema + LOGIN/HEARTBEAT/CLOSE lifecycle + notification wiring
│   ├── report-client.js  # Reporting core: payload build/truncation, retry and self-heal, MAC/IP detection, time formatting
│   ├── notifier.js       # Event notifications: switch/threshold/cooldown decisions, notification body rendering, calls dshWallNotifier
│   ├── presence.js       # Window-online tracking: SSE connection reference counting + grace period (pure logic, unit-testable)
│   └── settings-bridge.js# Loopback config-bridge routes: describe/mutate/probe/notify-test/presence(SSE), credential redaction and origin checks
└── tests/                # Pure-function unit tests + config-bridge/bundle contracts + UI rendering (Hook rules) + real Cordis lifecycle smoke tests
```

## License

[MIT](./LICENSE), copyright sduwall.
