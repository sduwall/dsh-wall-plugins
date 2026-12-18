# @sduwall/dsh-wall-notifier

English · [简体中文](README.zh.md)

A DSH plugin that wraps intranet **email** and **message sending** interfaces into one capability, exposed in two forms:

- **Cordis service** `ctx.dshWallNotifier` — for other plugins to call;
- **Tools** `notify_email` / `notify_message` — for the LLM to call.

## DSH Version Compatibility

Since 0.2.2 this plugin follows the unified baseline in the repository: **DSH `>=0.2.2-rc.5 <0.3.0`**, with `cordis ^4.1.0`, `cordis-plugin-loader ^1.1.0`, and `dsh-settings` / `dsh-tools` / `dsh-host-webserver` `>=0.2.2-rc.5 <0.3.0`.

- `0.2.2-rc.5` is the **unified initial baseline**: it locks cordis `~4.1.0`, loader `~1.1.0`, each `@deepseek-ai/dsh-*` to exactly `0.2.2-rc.5`, and schemastery `~3.19.0`.
- Versions above the baseline (e.g. `0.2.3-alpha.*`) may run, but must be verified on a real machine before registration; do not hand-write "verified".
- **Older generations are no longer promised**: the 0.1.x `installSettingsSection` interface (`0.1.2-alpha.2`~`0.1.6-alpha.1`) has left the peer range. Fallback detection for the old generation remains in source but is no longer listed as supported.
- **Verification**: `node scripts/verify-dsh-env.mjs` (at the repository root `scripts/`) really installs every published version in the declared range into a cache, then imports it and probes the contract; exit code `0` means pass.

To run on an older DSH, pin `@sduwall/dsh-wall-notifier@0.1.0`.

## Why Not an Existing MCP Server

The community already has implementations such as `aahl/mcp-notify` (WeCom/DingTalk/Feishu/Telegram), `Godzillas/im-notifier`, `decloudz/mcp-nodemailer` and `u1pns/sendmail-mcp`, all of which let the **LLM** send messages.

But an MCP server is an external process whose tools are registered into `ctx.tools` via `dsh-mcp-client`; **other DSH plugins cannot access them** — the only communication channel between plugins is a Cordis service. So whenever the requirement includes "other plugins must also use it", an in-host service layer is necessary.

This plugin's approach: the service layer and the tool layer share the same adapter layer and allowlist validation, so the two paths cannot diverge.

> If only "the model can send" is needed, an existing MCP server can be attached directly (managed with `dsh-wall-mcp-manager`, zero development). But when the intranet interface uses a custom protocol, adapting those projects costs about the same as this plugin, and they cannot provide a service layer.

## Quick Verification (NetEase 163 + Feishu)

Before the intranet interfaces are ready, these two public services can run the whole chain end to end — **the only changes are in these two channels; once the intranet interfaces are ready, switch the `http` channel and the upper layers stay untouched.**

### 1. Prepare Credentials

**NetEase 163 mailbox**: web version → Settings → POP3/SMTP/IMAP → enable SMTP → generate a **16-character client authorization code**. Two pitfalls:
- `pass` is the authorization code, **not** the mailbox login password (a wrong value shows as 535 authentication failure);
- the sender must exactly match the authenticated account, otherwise NetEase returns **553** rejection.

**Feishu group bot**: group settings → Group bots → Add custom bot → copy the Webhook URL. If the security setting uses "signature", put the key in `secret`; if it uses a "custom keyword", the message body must contain the keyword, **otherwise Feishu silently drops the message but still returns success**.

### 2. Install Dependencies and Self-check

```bash
pnpm install          # also installs optional nodemailer (needed only for SMTP)
```

```powershell
$env:NOTIFIER_MAIL_USER   = 'your_bot@163.com'
$env:NOTIFIER_MAIL_PASS   = 'ABCDEFGHIJKLMNOP'      # 16-character authorization code
$env:NOTIFIER_FEISHU_URL  = 'https://open.feishu.cn/open-apis/bot/v2/hook/xxx'
# $env:NOTIFIER_FEISHU_SECRET = 'xxxx'              # only when "signature" is selected
# $env:NOTIFIER_SIGN_SECRET   = 'yyyy'              # only when outbound content signing is used

node scripts/live-check.mjs          # self-check only; sends nothing
node scripts/live-check.mjs --send   # really send one email + one group message
```

When `NOTIFIER_SIGN_SECRET` is set, an extra signature self-check runs and **actual sends also carry the signature** — three things are verified: the signature computes and validates, changing one character fails immediately, and changing the key fails. The latter two matter more than the first: a test that only checks the positive case can pass even if the implementation computes the signature as a constant.

The self-check prints the actual Feishu payload to send, making it easy to compare fields against the official docs — Feishu webhooks cannot be probed tentatively (sending is a real send), so inspecting the payload is the most direct troubleshooting method.

### 3. Install into DSH

After verification, write the configuration into the profile's `cordis.patch.yml`
(`$DSH_HOME/profiles/<profile>/cordis.patch.yml`). A complete copy-paste example is in the header comments of the repository `cordis.patch.yml`. **Note that a patch replaces `config` wholesale, so write all keys.**

#### Recommended: Secrets via Environment Variables (not on disk)

Leave sensitive fields empty in YAML and inject them at runtime from same-named environment variables. This lets `cordis.patch.yml` be safely committed/synced; secrets are read from the environment only when the process starts:

```yaml
- id: dsh-wall-notifier
  config:
    enabled: true
    mail:
      mode: smtp
      smtp:
        preset: netease-163    # automatically gives smtp.163.com:465 (SSL)
        user: ''               # empty → NOTIFIER_MAIL_USER
        pass: ''               # empty → NOTIFIER_MAIL_PASS (16-char authorization code)
        from: ''               # empty → use user, avoiding 553
    im:
      mode: webhook
      webhook:
        platform: feishu
        url: https://open.feishu.cn/open-apis/bot/v2/hook/xxx
        secret: ''             # empty → NOTIFIER_FEISHU_SECRET
    policy:
      requireApproval: true    # require manual confirmation before model calls (on by default)
      allowedDomains: ['163.com']
```

Inject environment variables before starting DSH (either option):

```bash
# Option A: .env file + source (remember chmod 600; never commit it)
export NOTIFIER_MAIL_USER='your_bot@163.com'
export NOTIFIER_MAIL_PASS='ABCDEFGHIJKLMNOP'     # 16-character authorization code
export NOTIFIER_FEISHU_SECRET='feishu signing key' # only when Feishu "signature" is selected
# export NOTIFIER_SIGN_SECRET='xxxx'              # only when outbound content signing is enabled

# Option B: feed the same process environment via the system keychain / DSH's own secret mechanism
```

Variable precedence: **non-empty YAML value wins; empty/missing YAML falls back to the environment variable; neither means unconfigured**.

#### Alternative: Write Secrets Directly into settings.yaml

If you prefer not to use environment variables, fill `pass` / `secret` directly into `$DSH_HOME/settings.yaml`
(or the `cordis.patch.yml` above). Both locations are plaintext on disk and **must not be committed**.
`mail.smtp.pass`, `im.webhook.secret` and `signature.secret` are all `secret`-role fields; the settings UI does not echo plaintext, but **they remain plaintext on disk** — the environment-variable approach is safer.

## Integration Shapes

Configuration namespace `dsh-wall-notifier`:

```yaml
dsh-wall-notifier:
  enabled: true
  mail:
    mode: http            # default channel: http | smtp. Both blocks can coexist; see "Channel selection"
    http:
      url: https://intranet.example.com/api/mail/send
      method: POST
      token: ''           # credential, role('secret'), never leaves the machine
      timeoutMs: 15000
    smtp:                 # active when mode: smtp; requires pnpm add nodemailer
      preset: custom      # netease-163 | qq | gmail | custom
      host: smtp.intranet.example.com   # explicit config always overrides the preset
      port: 465
      secure: true
      user: bot@example.com
      pass: ''
      from: bot@example.com
  im:
    mode: http            # default channel: http | webhook. Same coexistence rule
    http:
      url: https://intranet.example.com/api/im/send
      token: ''
    webhook:              # group bot; the URL itself is a credential
      platform: wecom     # wecom | dingtalk | feishu
      url: ''
      secret: ''          # used for DingTalk signing
  policy:
    requireApproval: true   # manual confirmation before model calls; on by default
    allowExternal: false    # whether recipients outside the allowlist are permitted
    allowedDomains: ['example.com']
    allowedTargets: []
```

| Shape | Suitable for | Change point |
| --- | --- | --- |
| `http` | Intranet self-built send API (most common) | `createHttpAdapter` in `src/adapter.js`; change request-body field mapping |
| `smtp` | Standard SMTP (Exchange / Postfix / 163 / QQ / Gmail) | No change needed; choose a `preset` or set host/port |
| `webhook` | WeCom / DingTalk / Feishu group bots | `WEBHOOK_BUILDERS`; adjust the message body per platform |

A `preset` only provides defaults for `host` / `port` / `secure`; **explicit configuration always overrides**, and credentials are always filled in by yourself. It also marks which providers require "sender must match the authenticated account" (blocking at construction rather than waiting for 553), and where to obtain an authorization code.

`port` and `secure` must match: **465 is implicit TLS, use `secure: true`; 587/25 use STARTTLS, use `secure: false`**. With 465 + `secure: false` the server disconnects before the SMTP handshake and you only see `Unexpected socket close`, so this combination is rejected at parse time. If unsure, leave both empty (choose `auto` for encryption in the web panel) and fall back to the preset, which is most stable.

## Supported Send Formats

The unified request `format` can be `text` (default) / `markdown` / `html`. **Support differs by shape** — this is a target-platform capability difference, not a configuration issue:

| Shape | text | markdown | html |
| --- | --- | --- | --- |
| `http` | ✅ passthrough | ✅ passthrough | ✅ passthrough (depends on the intranet API) |
| `smtp` | ✅ `text` field | ⚠️ sent as plain text (not rendered) | ✅ `html` + automatic plain-text alternative |
| `webhook`·WeCom | ✅ `msgtype: text` | ✅ `msgtype: markdown` | ⬇️ degraded to plain text (tags stripped) |
| `webhook`·DingTalk | ✅ `msgtype: text` | ✅ `msgtype: markdown` (title auto-added) | ⬇️ degraded to plain text (tags stripped) |
| `webhook`·Feishu | ✅ `msg_type: text` | ✅ `msg_type: interactive` card + `lark_md` (title auto-added) | ⬇️ degraded to plain text (tags stripped) |

> **Feishu has no markdown message type.** Custom bots accept only `text` / `post` / `image` /
> `share_chat` / `interactive`; copying DingTalk's `msg_type: 'markdown'` is rejected.
> To render markdown you must use an interactive card with `lark_md` body tags.
> Also, Feishu signing `timestamp` uses **seconds**, while DingTalk uses **milliseconds** — the algorithm is the same
> (`base64(HMAC-SHA256(secret, "<ts>\n<secret>"))`); a wrong unit shows as signature verification failure.

Three rules:

1. **Degradation must be disclosed.** A format unsupported by the platform is degraded, but the receipt `detail` states "HTML unsupported, sent as plain text" — sending is irreversible, and silently changing format is worse than failing.
2. **Unknown values fall back to `text`.** If the model passes another value it does not error; it is sent as plain text, prioritizing readability.
3. **SMTP HTML always includes a plain-text alternative.** A message with only `html` and no `text` goes to spam in some clients and appears blank in plain-text clients.

When `subject` is missing, the required `title` for DingTalk/Feishu markdown falls back to the first body line (truncated to 64 characters) — models often provide only `body` and no `subject`; without this fallback the platform rejects the message.

To make SMTP render markdown, connect `marked` or `markdown-it` in `createSmtpAdapter` to convert to HTML; no upper-layer change is needed.

**When adapting to an intranet API, only change `src/adapter.js`.** The upper layer only knows the unified request:

```js
{ to: string[], subject?: string, body: string, format?: 'text'|'markdown'|'html' }
```

For example, if the intranet API expects field names `recipients` / `title` / `content`, change the `JSON.stringify(req)` line in `createHttpAdapter` to perform the mapping.

## Channel Selection

The four shapes are **not four-choose-one; they form two pairs, and the two within a pair can coexist**:

| Category | Channels | Notes |
| --- | --- | --- |
| Mail `mail` | `http` / `smtp` | `mode` selects the default; both config blocks can coexist |
| IM `im` | `http` / `webhook` | Same as above |

The benefit is switching channels without changing config or restarting — configure both, the default uses `mode`, and a send can temporarily switch:

```js
await ctx.dshWallNotifier.sendMail({ to: [...], subject: 'x', body: 'y' })             // default channel
await ctx.dshWallNotifier.sendMail({ to: [...], body: 'y' }, { via: 'smtp' })          // this send uses SMTP
await ctx.dshWallNotifier.sendMessage({ to: [...], body: 'y' }, { via: 'webhook' })    // this send uses a group bot
```

Switching is a **one-shot** behavior and does not rewrite the default channel. Passing a non-existent channel errors explicitly and lists available channels.

Three implementation conventions:

1. **Lazy construction.** A channel is created only when actually used. If SMTP is configured but HTTP is always used, the SMTP long connection is never established; if `nodemailer` is not installed, an error occurs only when SMTP is actually needed, without affecting the other channel.
2. **Rebuild on config change.** After changing the endpoint or credentials, the channel group is rebuilt; old channels are `dispose()`d in order (releasing the SMTP connection pool).
3. **The tool layer does not expose `via`.** Channels are infrastructure details; the model should not and need not know how many intranet paths exist. It only calls `notify_email` / `notify_message`, using the default channel configured by the administrator.

Query current channels:

```js
ctx.dshWallNotifier.channels
// → { mail: { default: 'http', available: ['http','smtp'] },
//     im:   { default: 'webhook', available: ['http','webhook'] } }
```

## Settings Panel (inside native DSH settings; no separate backend)

The plugin's configuration UI appears **directly in the DSH settings panel**; no separate backend service is needed. Implementation has two layers:

1. **Data layer** — `src/index.js` calls `installSettingsSection` to register the config Schema into DSH's `settings` service, making configuration readable/writable and hot-reloadable.
2. **UI layer (key)** — `lib/client.js` is a browser bundle (loaded by the host via the `dsh.client` declaration in `package.json`). It uses `ctx.slots.inject('settings.section', ...)` to register a "**Notification (Wall Notifier)**" section in the DSH settings panel; the component reads/writes config, runs self-checks and sends tests through the bridge `/dsh-wall-notifier/api/*`.

After the host loads the plugin, the section appears in settings; saving hot-reloads without restarting DSH. **This is the standard usage of a DSH plugin** — the reference plugin `dsh-wall-mcp-manager` uses the same mechanism (`lib/client.js` + `dsh.client.inject` in `package.json`).

> Preset note: because the official DSH settings RPC has a hardcoded `WEB_SETTINGS_NAMESPACES` allowlist for third-party namespaces (it rejects `dsh-wall-notifier`), the UI layer does not use the official RPC but a self-built bridge (`src/ui-server.js` registered on the host's `webServer`). Therefore the panel can read/write only when the **host has `webServer` enabled** — and the DSH client settings UI itself depends on `webServer`, so the two are consistent.

### Config Items Covered by the Panel

At the top is the master "enable this plugin" switch; below, fields are grouped by **Tabs**, showing only the current tab's fields:

- **Mail channel**: `http` (self-built gateway) / `smtp` (163/QQ/Gmail presets + custom); fields show/hide by mode; configurable default sender `from` and default recipients.
- **Message channel**: `http` (self-built gateway) / `webhook` (group bots) — Feishu / WeCom / DingTalk; configurable platform, Webhook URL and signing secret; default recipients.
- **Recipient policy**: recipient/domain allowlists, whether to allow recipients outside the allowlist, and whether model calls require manual confirmation.
- **Outbound signing** (optional): HMAC key.
- Toolbar (above tabs, global): save config, run self-check, send test — the test button follows the current tab and switches between "send test email / send test message".

### Backend Bridge Endpoints (all via `ctx.settings`; secrets never reach the browser)

| Method | Path | Description |
| --- | --- | --- |
| GET  | `/dsh-wall-notifier/api/config` | Read current config (redacted via `redactSecrets`) |
| PUT  | `/dsh-wall-notifier/api/config` | Merge-save (empty-string secrets are not merged, avoiding overwriting existing values) |
| POST | `/dsh-wall-notifier/api/test`   | Send a test email/message |
| GET  | `/dsh-wall-notifier/api/verify` | Channel self-check (sends nothing) |

### Real-Host Verification

When the host has `webServer` enabled (the DSH client settings UI itself depends on it), start DSH and open **Settings → Notification (Wall Notifier)** to see the section. You can also verify real credentials without the UI by running `node scripts/live-check.mjs`.

## How Other Plugins Use It

```js
export const inject = ['dshWallNotifier']

export function apply(ctx) {
  // Optional: self-check policy first, to avoid being rejected after sending
  const verdict = checkRecipients(['someone@example.com'], ctx.dshWallNotifier.policy)
  if (!verdict.ok) return

  await ctx.dshWallNotifier.sendMail({
    to: ['someone@example.com'],
    subject: 'Build completed',
    body: 'Pipeline #123 passed',
  })
}
```

The service layer **does not perform manual confirmation** (that is the gate for model calls); calls initiated by plugins themselves are the caller's responsibility.

Service methods always return a promise: when disabled, `current()` throws synchronously, and if the method itself is not `async`, the caller's `.catch()` would blow up before being attached.

## How the LLM Uses It

Two tools are registered; the model calls them by name and does not need to know how many intranet channels exist:

| Tool | `to` | Description |
| --- | --- | --- |
| `notify_email` | **Required** | Allowlisted email addresses, comma-separated for multiple |
| `notify_message` | May be omitted under the webhook channel | The target is determined by the group bound to the bot; required under the `http` channel |

Before execution, calls pass through the `tools/pre-execute` gate for manual confirmation (disable with `requireApproval: false`); the allowlist and adapter run only at execution time. Failures always return `{ ok: false, detail }`, so the model can read the concrete reason (wrong authorization code, allowlist block, platform business error) instead of a stack trace.

## Outbound Content Signing (Optional)

How can the recipient trust that an email really came from this system and that its content was not altered in transit? When enabled, the actual delivered content is signed with HMAC-SHA256 before sending and the signature is sent with the message; the peer recomputes it with the same key and rules to verify.

**It is a signature, not encryption.** Content remains plaintext readable. It proves **origin and integrity**, providing no confidentiality — do not use it to send passwords.

### Configuration

```yaml
signature:
  enabled: true
  secret: ''          # HMAC key; the receiving side uses the same key to verify
  keyId: default      # key identifier; supports two coexisting keys during rotation
  placement: both     # both | header | body
  maxAgeSec: 0        # validity window in seconds for verification; 0 = no time check
```

Disabled by default. A signature is meaningful only when "the peer holds the same key and has a verification program"; otherwise it is just noise at the end of the body — confirm the receiving side is ready before enabling.

`placement` decides where the signature goes:

| Value | Behavior |
| --- | --- |
| `both` (default) | Written to email/HTTP headers and at the end of the body. Headers are program-friendly; the body survives forwarding |
| `header` | Header only; body stays clean |
| `body` | Body only |

The webhook channel has **no custom headers** (all sendable fields are fixed by the platform), so signatures always go in the body there.

### What Is Signed

The signature covers `recipients + subject + body + timestamp + keyId`, normalized as JSON before HMAC. **Use JSON rather than newline concatenation**: a body almost always contains newlines, and concatenating fields by newline would make "moving a bit from the end of the subject to the start of the body" and "a longer subject with a shorter body" produce the same material — an exploitable shifting attack.

The key point: **what is signed is the actual delivered content, not the request received at the entry point.** So signing happens in the adapter layer; the tool and service layers do not touch it:

| Channel | Signature coverage |
| --- | --- |
| `smtp` | The plain-text canonical form (the `text` alternative of an HTML email is obtained via `stripTags`; both views verify the same material), recipients, subject |
| `http` | `to` / `subject` / `body` in the envelope — exactly what the peer sees |
| `webhook` | The **body string** in the platform payload, plus a separate title field; WeCom and plain-text messages have no separate title, so an empty string is signed |

Two deliberate exceptions:

- **`to` is not signed for webhook.** The target of a group bot is determined by the group bound at creation; `to` does not affect delivery, and signing it would only add a field the verifier cannot match.
- **The signature block itself is not part of the signed material.** Otherwise the recipient could never reproduce it (chicken-and-egg) — the `-----BEGIN NOTIFIER SIGNATURE-----` block in the body is appended after signing.

### How the Receiving Side Verifies

```js
import { verifyDelivered } from './src/signature.js'

// Pass the received body, subject and recipients; the signature block in the body is stripped automatically
const verdict = await verifyDelivered(
  { to: ['a@example.com'], subject: 'Build completed', body: receivedText },
  { enabled: true, secret: 'same key', keyId: 'default', maxAgeSec: 3600 },
)
// → { ok: true, reason: 'signature valid' }
```

The same capability is exposed in the plugin; a receive-only deployment with `enabled: false` can still use it:

```js
await ctx.dshWallNotifier.verifySignature({ to, subject, body })
```

`maxAgeSec` is checked only when set, for replay protection: a valid signed old message is rejected if redelivered. In environments with clock skew, a small margin is allowed — a signer clock slightly ahead of the verifier permits 60 seconds of "future" deviation; beyond that it is rejected (moving the clock forward is a common way to bypass time validity).

### Key Rotation

The signature carries `keyId`; the verifier selects the key by it. During rotation both coexist: new messages are signed `kid=v2`, the verifier accepts both `v1`/`v2`, and `v1` is removed after all old messages expire.

### Limitations

- **Not encryption.** Plaintext in transit; only origin and integrity are proven.
- **Does not defend against insiders.** Anyone with the `secret` can produce a valid signature; the key and code have the same protection level.
- **Does not defend against deletion.** An attacker deleting the whole message is easier than tampering with it; the signature cannot help with "not received".
- **The model cannot decide whether to sign.** The tool layer deliberately does not expose signing parameters — that is an administrator deployment decision; letting the model choose would let it turn signing off.

## Security Design

The first three lines of defense handle "don't send to the wrong place"; outbound signing handles "the receiver can verify authenticity"; the two are complementary and do not overlap. What follows is still about sending correctly.

Sending is an irreversible external side effect, and the model's recipient judgment may come from polluted context (inducement in email bodies or web content), so there are three defenses:

1. **Hard allowlist validation** (`src/policy.js`): domain allowlist + full-address allowlist; everything outside the allowlist is denied by default; `allowExternal: true` permits it. When rejected, **not a single byte is sent** — validation runs before the request is constructed.

   **The only exception: group-bot webhook channels do not validate recipients.** Their target is the group bound when the bot was created; whatever `to` the model passes cannot change it, and validation would only force a placeholder into `allowedTargets` with no security benefit. The adapter marks this with `usesRecipients: false`, and the upper layer skips validation accordingly; switching `im.mode` to `http` automatically restores validation.
2. **Manual confirmation** (`tools/pre-execute` hook): model calls return `{ kind: 'ask' }` by default and the host shows a confirmation. Disable with `policy.requireApproval: false` — recommended only in controlled scenarios.
3. **Credentials never leave the machine**: `token` / `pass` / `secret` are `role('secret')`; settings `redactSecrets` strips them and the UI shows only "configured / not configured".

Additionally: **cancellation propagates downward**. Tool execution forwards `exec.signal`; when the user interrupts, in-flight requests are abandoned immediately.

## Installation

```bash
dsh plugin --profile <profile> add @sduwall/dsh-wall-notifier
# or a local source directory
dsh plugin --profile <profile> add ./dsh-wall-notifier
```

The factory default is `enabled: false`; installation itself makes no requests. Deployment-level config goes in the profile's `cordis.patch.yml` (note the patch replaces `config` wholesale). Sensitive fields (account / authorization code / signing key / signature key) left empty are read automatically from same-named environment variables (`NOTIFIER_MAIL_USER`, `NOTIFIER_MAIL_PASS`, `NOTIFIER_FEISHU_SECRET`, `NOTIFIER_SIGN_SECRET`), so `cordis.patch.yml` can be committed safely; secrets are injected only at runtime and never persisted. If environment variables are not used, consider `$DSH_HOME/settings.yaml` (still plaintext on disk; do not commit it).

## About the Settings UI

The configuration panel goes **directly into native DSH settings** (see "[Settings Panel](#settings-panel-inside-native-dsh-settings-no-separate-backend)" above); after the host loads the plugin, a "Notification (Wall Notifier)" section appears and saves hot-reload. It is implemented in two layers:

1. **Data layer `installSettingsSection`** — registers the config Schema into DSH's `settings` service, providing read/write and hot-reload (adapters are rebuilt immediately on change).
2. **UI layer `lib/client.js`** — a browser bundle loaded by the host via the `dsh.client` declaration; it uses `ctx.slots.inject('settings.section', ...)` to register the form into the settings panel; the form communicates with the backend through the bridge `/dsh-wall-notifier/api/*` (the bridge is registered by `src/ui-server.js` on the host `webServer`).

> The reason for a self-built bridge instead of the official settings RPC: the official `WEB_SETTINGS_NAMESPACES` allowlist is hardcoded and rejects third-party plugin namespaces. The panel is usable only when the **host has `webServer` enabled** (and the DSH client settings UI itself depends on `webServer`, so they are consistent).

If the host does not enable `webServer`, the section in native settings cannot read/write (but configuration can still be changed via `settings.yaml` or a bundle-layer patch).

## Directory Structure

```
dsh-wall-notifier/
├── package.json           # Bundle declaration (dsh.bundle.patch)
├── cordis.patch.yml       # Plugin entry and default config (factory enabled: false)
├── src/
│   ├── index.js           # Plugin entry: Config Schema + provide service + register tools + approval hook + optional Web UI
│   ├── adapter.js        # Adapter layer: unified request → intranet API (the only file needing changes)
│   ├── signature.js      # Optional outbound content signing: HMAC sign/verify
│   ├── policy.js         # Recipient allowlist validation
│   ├── tools.js          # defineTool: notify_email / notify_message
│   └── ui-server.js       # Optional Web config backend (bridge): /api/config|test|verify
├── lib/
│   └── client.js          # Browser bundle: registers the "Notification" section in DSH settings (dsh.client)
├── scripts/
│   └── live-check.mjs     # Real-machine self-check: verify 163/Feishu/signing with real credentials; dry-run capable
└── tests/
    ├── adapter.test.mjs   # Adapter layer: handling of three formats per shape (stubbed fetch, no network)
    ├── signature.test.mjs # Signing: computes/verifies; tamper/wrong-key/expiry all fail
    ├── plugin.test.mjs    # Plugin layer: Schema/service/tools/gate in a real Cordis context
    └── ui.test.mjs        # Web backend bridge: routes/redaction/deep-merge/test/self-check
```

```bash
pnpm test                  # adapter + signature + plugin + UI all pass (no network, no real credentials)
pnpm run test:adapter      # adapter only
pnpm run test:signature    # signature only
pnpm run test:plugin       # plugin only
pnpm run test:ui           # Web backend bridge (22 assertions)
pnpm run check             # syntax check of source and tests
node scripts/live-check.mjs          # real-machine self-check; sends nothing
node scripts/live-check.mjs --send   # really send one email + one group message
```

> Send-related cases in `plugin.test.mjs` deliberately use the `http` channel: **SMTP uses raw sockets and cannot be intercepted by `fetch` stubs**, so running the smtp channel would really connect to `smtp.163.com`.
> Real-machine SMTP verification is left to `live-check.mjs`, which is where real credentials should be used.

## Switching to Your Own Intranet API

Once the intranet mail/message service is ready, change two places and leave the rest untouched:

1. Set `mail.mode` / `im.mode` to `http` in config and fill in the intranet URL and token;
2. If the intranet field names differ from the unified request (`to` / `subject` / `body` / `format`), change the `JSON.stringify(req)` mapping in `createHttpAdapter`.

The `smtp` and `webhook` blocks can be **kept** as fallback channels; at runtime you can temporarily switch with `{ via: 'smtp' }`, giving a retreat if the intranet API has problems.
