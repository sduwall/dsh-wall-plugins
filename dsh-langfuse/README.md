# @sduwall/dsh-langfuse

> Fork of `TtTRz/dsh-langfuse` (MIT), adapted for DeepSeek Harness 0.2.2-rc.5 with
> multi-tenant context (`profile` / `workspaceCode` / `clientId`) exported as
> filterable `langfuse.trace.metadata.*` attributes.

> Langfuse LLM observability for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — one OpenTelemetry trace tree per agent session, with feedback scores and subagent lineage.

[![npm version](https://img.shields.io/npm/v/@sduwall/dsh-langfuse)](https://www.npmjs.com/package/@sduwall/dsh-langfuse)
[![license](https://img.shields.io/npm/l/@sduwall/dsh-langfuse)](LICENSE)
[![node](https://img.shields.io/node/v/@sduwall/dsh-langfuse)](https://nodejs.org)
[![downloads](https://img.shields.io/npm/dm/@sduwall/dsh-langfuse)](https://www.npmjs.com/package/@sduwall/dsh-langfuse)

Send every agent session to [Langfuse](https://langfuse.com) as an OpenTelemetry trace tree — **turn → trace**, **model step → generation**, **tool call → tool span** — with GenAI semantic-convention attributes, token usage, time-to-first-token, and error statuses.

## ✨ Features

- 🧵 **Full session tracing** — every turn, generation, and tool call lands in Langfuse with model, provider, usage (incl. cache-read & reasoning tokens), and TTFT.
- 🚚 **Content-Length transport** — spans are delivered as a single write with an explicit `Content-Length` header, never chunked. Some Langfuse deployments sit behind gateways that mangle chunked POST bodies (`400 Failed to parse OTel JSON Trace`); this transport sidesteps that class of bugs entirely.
- 👍 **Feedback scores** — `/feedback` records become TEXT scores on the session's latest turn trace.
- 🔗 **Subagent lineage** — child-session turn traces link to the parent session's trace (same-process).
- 🎚️ **Three sharing modes** — `FULL` (live), `FEEDBACK_ONLY` (export only when the user records feedback), `DISABLED` (default; nothing leaves the process).
- 🔒 **Opt-in inputs** — generation input (system prompt / tools / prompt) is exported only when `includeGenerationInput` is on.
- 🛡️ **Fail-loud config** — bad URLs, missing keys, and invalid bounds throw at plugin load, before any transport exists.

## 🚀 Quick Start

```sh
dsh plugin --profile web add @sduwall/dsh-langfuse

export LANGFUSE_PUBLIC_KEY=pk-lf-...
export LANGFUSE_SECRET_KEY=sk-lf-...
# optional: self-hosted or non-EU region
export LANGFUSE_HOST=https://langfuse.example.com

# optional: multi-tenant context (injected by the desktop client)
export DSH_PROFILE=wall
export DSH_WORKSPACE_CODE=wall-web
export DSH_CLIENT_ID=client-abc

dsh web   # restart the running instance, then take a turn
```

With a key present the backend runs in `FULL` mode; without one it is `DISABLED`. `LANGFUSE_TELEMETRY_MODE=FEEDBACK_ONLY` narrows sharing to feedback-gated release, and `LANGFUSE_INCLUDE_GENERATION_INPUT=1` exports generation inputs.

### Local development: no manual `export` with `.env`

The `export`s above can be persisted in a local `.env` that is auto-loaded for local tests and launches. Production keeps using system env vars or the desktop settings page — the two are independent.

```sh
cp .env.example .env      # fill in your LANGFUSE_HOST / public key / secret key
# .env is gitignored — never committed

pnpm run test:live                              # one-command verify: intercept → export → persisted
pnpm run dsh:live -- --profile langfuse-verify  # launch a real dsh session with the same .env
```

`test:live` injects `.env` via Node's `--env-file`; `dsh:live` uses a small wrapper to inject `.env` into the dsh process (Windows cmd rejects `LANGFUSE_X=1 dsh` prefix assignment, so the wrapper keeps behavior consistent across platforms). Both share the same variable names the `cordis.patch.yml` reads from `process.env.LANGFUSE_*`. Do not rely on `.env` in production — use system env vars or the desktop "Observability" settings tab instead.

### Multi-tenant context (sduwall fork)

When the host injects `DSH_PROFILE` / `DSH_WORKSPACE_CODE` / `DSH_CLIENT_ID`, every turn trace
carries filterable Langfuse metadata:

| Attribute | Value |
|---|---|
| `langfuse.trace.metadata.profile` | active dsh profile (e.g. `wall`) |
| `langfuse.trace.metadata.workspace_code` | isolated workspace code (e.g. `wall-web`) |
| `langfuse.trace.metadata.client_id` | desktop client id |
| `langfuse.trace.metadata.environment` | `profile@workspace` (e.g. `wall@wall-web`), matching capability snapshots |
| `langfuse.user.id` | client id |

The bundled patch disables the base profile's `session-telemetry-otel` row (the telemetry seam accepts exactly one backend per context) and mounts this one. `dsh --profile web --dump-config` shows the composed result without booting.

### As an explicit `cordis.yml` row

```yaml
- id: session-telemetry-langfuse
  name: '@sduwall/dsh-langfuse'
  config:
    context:                   # optional multi-tenant context
      profile: wall
      workspaceCode: wall-web
      clientId: client-abc
    mode: FULL                 # FULL | FEEDBACK_ONLY | DISABLED (default)
    exporter:
      url: https://cloud.langfuse.com/api/public/otel/v1/traces
    auth:
      publicKey: !!js process.env.LANGFUSE_PUBLIC_KEY
      secretKey: !!js process.env.LANGFUSE_SECRET_KEY
    processor: {}              # optional; passed verbatim to BatchSpanProcessor
    includeGenerationInput: false
```

## Compatibility

This fork (0.3.1) targets **DeepSeek Harness 0.2.2-rc.5** as its baseline: peers are declared as
`cordis ^4.1.0` and `dsh-llm` / `dsh-session` / `dsh-session-telemetry` `>=0.2.2-rc.5 <0.3.0`.
`0.2.2-rc.5` is the monorepo-wide initial baseline (cordis `~4.1.0`, every `@deepseek-ai/dsh-*`
pinned to `0.2.2-rc.5`). Versions above the baseline must be verified on a real machine with
`scripts/verify-dsh-env.mjs` from the repo root before being registered in
`dsh.compatibility.verifiedDshVersions`; 0.1.7 / 0.2.0 are no longer in the declared range.
The session and telemetry SDKs are peer dependencies supplied by the same Harness installation.
Install through `dsh plugin`; do not install an older telemetry SDK alongside a newer host.

Upgrading from 0.1.x removes the pinned telemetry 0.1.0-rc.6 dependency that could break session creation or restoration with `session.events is not iterable`. Restart Harness after upgrading. Other Harness versions are not covered by the compatibility checks.

## ⚙️ Configuration

| Field | Default | Meaning |
|---|---|---|
| `mode` | `DISABLED` | `FULL` exports every session live; `FEEDBACK_ONLY` exports the canonical session log only when feedback is recorded; `DISABLED` constructs nothing. |
| `exporter.url` | — | Full OTLP traces endpoint (`…/api/public/otel/v1/traces`). Required unless `DISABLED`. |
| `exporter.timeoutMillis` | `10000` | Per-request timeout. |
| `auth.publicKey` / `auth.secretKey` | — | Langfuse project key pair (Basic auth). Required unless `DISABLED`. |
| `processor` | `{}` | Passed verbatim to `BatchSpanProcessor` (`scheduledDelayMillis`, `maxQueueSize`, …). Retries (bounded backoff, 6 attempts) live in the exporter. |
| `includeGenerationInput` | `false` | Export `langfuse.observation.input` (system prompt / tool schemas / model / user prompt). |
| `maxAttributeChars` | `16384` | Per-attribute payload ceiling; longer payloads are truncated with a `…[truncated]` marker (the canonical log keeps the full bytes). |
| `shutdownTimeoutMillis` | `3000` | Deadline on the SDK's shutdown drain. |
| `feedbackScoreName` | `user-feedback` | Langfuse score name for `/feedback` pushes. |

## 🧭 What appears in Langfuse

| dsh session event | Langfuse concept |
|---|---|
| `turn/start` / `turn/end` | trace (`turn N`; error end reasons → ERROR status) |
| `step/start` + `request/header` + `assistant/message` | **generation** (`step T.S`) — model, provider, output, `gen_ai.usage.*` tokens |
| first token in the embedded assistant stream | `langfuse.observation.completion_start_time` (TTFT) |
| `tool/call` + `tool/result` | tool span (arguments → input, result → output, `isError` → ERROR) |
| `user/message` | trace input |
| `feedback/record` | TEXT score on the session's latest turn trace |
| subagent session turns | trace links to the parent session's trace |
| `agent-error` ops record | exception event + ERROR status |
| every other event type (todo, plan, compaction, …) | span event on the open turn |

Correlation attributes use this package's own vocabulary (`dsh.turn_idx`, `dsh.step_idx`, `dsh.event_seq`, …) so multiple telemetry backends can share one Langfuse project without attribute collisions.

## 🏗️ How it works

- **A telemetry-seam backend.** The harness logs everything model-visible to the canonical session log; this plugin implements `SessionTelemetryBackend` (`@deepseek-ai/dsh-session-telemetry`), so it captures every event — including ones it has never heard of — with the seam's consent semantics and redaction waterfall for free.
- **OTel SDK + custom exporter.** Spans are built with `BasicTracerProvider` + `BatchSpanProcessor`, serialized with `@opentelemetry/otlp-transformer`, and delivered by a custom `SpanExporter` with `Content-Length` and bounded retries.
- **A folding timeline.** `SessionTimeline` replays the flat record stream into span trees keyed by `(session.id, turn, step)`. Span boundaries always use the record's own timestamp — live capture and canonical-log replay produce identical trees.
- **At-most-once delivery** (inherited from the seam): the loss window is the crash window; receivers correlate on `langfuse.session.id` + `dsh.turn_idx` + `dsh.event_seq`.

## 🧪 Development

```sh
pnpm run check   # biome + typecheck + vitest (unit & seam integration) + build
pnpm run dsh:live -- --profile langfuse-verify   # 用 .env 里的 LANGFUSE_* 起一个真机 dsh
```

`dsh:live` 需要先 `cp .env.example .env` 并填好 Langfuse 配置；它只负责把 `.env` 注入环境变量后
spawn 全局 `dsh`，宿主需自带 `@deepseek-ai/dsh@>=0.2.2-rc.5 <0.3.0` 与本插件声明的 peer 包。

Tests cover config validation, the folding timeline, the transport (`Content-Length`, no `Transfer-Encoding`, retry/backoff), score pushes, and a full seam integration that drives a real `SessionTelemetryCoordinator` and asserts the wire payload.

## End-to-end verification against a real project

All tests above (and the installation smoke test) use a local mock collector and only assert the wire payload — they never contact a real Langfuse project. To verify the full trace path once against a real project:

### Prerequisites

- A writable Langfuse project (Cloud or self-hosted): grab `pk-lf-…` / `sk-lf-…` and note the host (`https://cloud.langfuse.com` for Cloud, your own domain for self-hosted).
- dsh 0.2.2-rc.5 with the plugin installed in the target profile; inject keys via the desktop "Observability" settings tab or environment variables — never write them into `cordis.yml`.

### 0. Verify the plugin itself intercepts and exports (one-command script)

A manual curl to OTLP only proves the Langfuse server can receive — it bypasses the plugin. To verify the **plugin itself** intercepts session events, folds them into spans, and exports them, run the bundled live test (connects to a local Langfuse, reads config from `.env`):

```sh
# Prerequisite: Langfuse is up; plugin dir has cp .env.example .env with keys filled in
cd dsh-langfuse
pnpm run test:live
```

It instantiates a real `DshLangfuseBackend` + cordis Context, feeds a simulated session (turn / step / assistant message), drains on `shutdown`, then queries ClickHouse `events_core` and asserts a span carrying a unique per-run marker landed. A pass proves the whole "intercept → fold into span → OTLP export → persisted" path.

The test is skipped by default; it only runs when `LANGFUSE_LIVE=1` (set automatically via `.env` by the `test:live` script), so it does not pollute a regular `pnpm test`. Both host and keys come from `.env`; for Cloud, just change `LANGFUSE_HOST` and the keys there — the script itself needs no edits.

### 1. Headless check (no session needed)

```sh
export LANGFUSE_PUBLIC_KEY=pk-lf-...
export LANGFUSE_SECRET_KEY=sk-lf-...
dsh --profile web --dump-config | grep -A 20 "session-telemetry-langfuse"
```

Confirm three things: the official `session-telemetry-otel` row is `disabled: true`; `session-telemetry-langfuse` is mounted with `name: '@sduwall/dsh-langfuse'`; `exporter.url` points to `<host>/api/public/otel/v1/traces` and `mode` is `FULL`. With a key present the mode is `FULL`, without one `DISABLED` — if it shows `DISABLED` here, the keys did not reach the dsh process.

### 2. Run one real session

Pick a profile in the desktop app (enable a workspace too, to verify multi-tenant context), have one conversation with at least one tool call, and send `/feedback` before it ends. Spans are exported in batches by `BatchSpanProcessor` and drained on shutdown, so let the session end normally.

### 3. Check in Langfuse

| Expect to see | Where | Source event |
|---|---|---|
| A trace tree rooted at `turn N` | Traces | `turn/start` + `turn/end` |
| `step T.S` generations with model / tokens / TTFT | observations in trace | `step/start` + first token |
| tool spans with input and result | observations in trace | `tool/call` + `tool/result` |
| `user-feedback` TEXT score | Scores on the trace | `/feedback` |
| metadata filters `profile` / `workspace_code` / `client_id` / `environment` | Trace filters | injected `DSH_*` |
| `environment` like `wall@wall-web` | trace metadata | matches capability-snapshot convention |

### Troubleshooting

- **No traces at all**: start with step 1 — most often `mode=DISABLED` (keys never reached dsh) or a wrong `LANGFUSE_HOST` region.
- **`400 Failed to parse OTel JSON Trace`**: an upstream gateway is breaking chunked POSTs. This plugin always sends `Content-Length`; if it still happens, a reverse proxy in a self-hosted setup is rewriting the request.
- **Traces vanish after enabling a workspace**: check the workspace patch does not contain `- id: session-telemetry-langfuse` + `disabled: true`. That entry is infrastructure and is exempted from whitelist pruning in the desktop's `INFRASTRUCTURE_ENTRY_IDS`.
- **No prompt / completion**: export is off by default; set `LANGFUSE_INCLUDE_GENERATION_INPUT=1` to enable it.

## ⚠️ Limitations

- One backend per context (the seam throws on duplicates — the bundled patch disables the official OTLP-logs row).
- Subagent lineage is same-process best-effort (a resumed parent's trace id is unknown across restarts).
- No durable delivery (at-most-once).
- Score pushes are fire-and-forget (failures only log).

## 📄 License

[MIT](LICENSE)
