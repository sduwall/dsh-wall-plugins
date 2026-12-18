# @sduwall/dsh-langfuse

>  fork 自 `TtTRz/dsh-langfuse`（MIT），适配 DeepSeek Harness 0.2.2-rc.5，新增多租户上下文
> （`profile` / `workspaceCode` / `clientId`），以可过滤的 `langfuse.trace.metadata.*` 属性上报。

> [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 Langfuse LLM 可观测插件——每个 agent 会话一棵 OpenTelemetry trace 树，附反馈打分与子 agent 血缘。

[![npm version](https://img.shields.io/npm/v/@sduwall/dsh-langfuse)](https://www.npmjs.com/package/@sduwall/dsh-langfuse)
[![license](https://img.shields.io/npm/l/@sduwall/dsh-langfuse)](LICENSE)
[![node](https://img.shields.io/node/v/@sduwall/dsh-langfuse)](https://nodejs.org)

把每个 agent 会话以 OpenTelemetry trace 树上报到 [Langfuse](https://langfuse.com)：**turn → trace**、**模型 step → generation**、**工具调用 → tool span**，带 GenAI 语义约定属性、token 用量、首 token 时间与错误状态。

## ✨ 特性

- 🧵 **全链路追踪**——每轮 turn、每次 generation、每个工具调用都进 Langfuse，含模型/供应商/用量（含缓存与推理 token）/TTFT
- 🚚 **Content-Length 传输**——报文单次写入并显式带 `Content-Length`，绝不发 chunked。部分 Langfuse 部署的前置网关会破坏 chunked 的 POST 体（`400 Failed to parse OTel JSON Trace`），本传输从根上绕开这类问题
- 👍 **反馈打分**——`/feedback` 记录变成挂在最近一轮 turn trace 上的 TEXT score
- 🔗 **子 agent 血缘**——子会话的 turn trace 链接到父会话的 trace（同进程）
- 🎚️ **三种上报模式**——`FULL`（实时）/ `FEEDBACK_ONLY`（用户记录反馈时才上报）/ `DISABLED`（默认，不出网）
- 🔒 **可选 input**——generation input（system prompt / 工具 / prompt）仅在 `includeGenerationInput` 开启时导出
- 🛡️ **配置失败即报错**——非法 URL、缺密钥、非法数值在插件加载时即抛出

## 🚀 快速开始

```sh
dsh plugin --profile web add @sduwall/dsh-langfuse

export LANGFUSE_PUBLIC_KEY=pk-lf-...
export LANGFUSE_SECRET_KEY=sk-lf-...
# 可选：自建实例或非 EU region
export LANGFUSE_HOST=https://langfuse.example.com

# 可选：多租户上下文（由桌面端注入）
export DSH_PROFILE=wall
export DSH_WORKSPACE_CODE=wall-web
export DSH_CLIENT_ID=client-abc

dsh web   # 重启实例，聊一轮即可在 Langfuse 看到 trace
```

有 key 即 `FULL` 实时上报；无 key 则 `DISABLED`。`LANGFUSE_TELEMETRY_MODE=FEEDBACK_ONLY` 收敛为反馈门控，`LANGFUSE_INCLUDE_GENERATION_INPUT=1` 导出 generation input。

### 本地开发：用 `.env` 免手动设置

上面那些 `export` 可以持久化到本地 `.env`，本地测试/启动自动加载，无需每次手敲；生产部署仍用系统环境变量或桌面端设置页，互不影响。

```sh
cp .env.example .env      # 填入自己的 LANGFUSE_HOST / 公钥 / 私钥
# .env 已被 .gitignore 忽略，不会提交

pnpm run test:live                              # 一键验证插件拦截 → 上报 → 落库
pnpm run dsh:live -- --profile langfuse-verify  # 用同一份 .env 启动真实 dsh 会话
```

`test:live` 用 Node 的 `--env-file` 把 `.env` 注入验证脚本；`dsh:live` 用包装脚本把 `.env` 注入 dsh 进程（Windows 上 `LANGFUSE_X=1 dsh` 前缀赋值不可用，故用包装脚本保证跨平台一致）。两份用途共用同一批变量名 —— 与 `cordis.patch.yml` 读取的 `process.env.LANGFUSE_*` 完全一致。生产环境不要依赖 `.env`，改用系统环境变量或桌面端「可观测」设置页（配置存到本地文件后由客户端注入 dsh）。

### 多租户上下文（sduwall fork）

宿主注入 `DSH_PROFILE` / `DSH_WORKSPACE_CODE` / `DSH_CLIENT_ID` 后，每条 turn trace 带以下可过滤元数据：

| 属性 | 值 |
|---|---|
| `langfuse.trace.metadata.profile` | 当前 profile（如 `wall`） |
| `langfuse.trace.metadata.workspace_code` | 工作台码（如 `wall-web`） |
| `langfuse.trace.metadata.client_id` | 桌面客户端 ID |
| `langfuse.trace.metadata.environment` | `profile@workspace`（如 `wall@wall-web`），与能力快照口径一致 |
| `langfuse.user.id` | 客户端 ID |

自带 patch 会禁用 dsh-base 的 `session-telemetry-otel` 行（seam 每个 context 只接受一个后端）并挂载本包；`dsh --profile web --dump-config` 可不启动直接查看组合结果。

### 显式 `cordis.yml` 行

```yaml
- id: session-telemetry-langfuse
  name: '@sduwall/dsh-langfuse'
  config:
    context:                   # 可选多租户上下文
      profile: wall
      workspaceCode: wall-web
      clientId: client-abc
    mode: FULL                 # FULL | FEEDBACK_ONLY | DISABLED（默认）
    exporter:
      url: https://cloud.langfuse.com/api/public/otel/v1/traces
    auth:
      publicKey: !!js process.env.LANGFUSE_PUBLIC_KEY
      secretKey: !!js process.env.LANGFUSE_SECRET_KEY
    processor: {}              # 可选；原样透传给 BatchSpanProcessor
    includeGenerationInput: false
```

## 兼容性

本 fork（0.3.1）的兼容基线是 **DeepSeek Harness 0.2.2-rc.5**：peer 依赖声明为
`cordis ^4.1.0` 与 `dsh-llm` / `dsh-session` / `dsh-session-telemetry` `>=0.2.2-rc.5 <0.3.0`。
会话及遥测 SDK 由同一套 Harness 安装提供，使用 `dsh plugin` 安装。

`0.2.2-rc.5` 是仓内统一初始基线（该版本锁定 cordis `~4.1.0`、各 `@deepseek-ai/dsh-*` 精确 `0.2.2-rc.5`）。
比基线更高的版本先用仓根 `scripts/verify-dsh-env.mjs` 真机验证，通过后再补进
`dsh.compatibility.verifiedDshVersions`；旧版 0.1.7/0.2.0 不再在声明范围内。

从 0.1.x 升级后，将移除固定的遥测 0.1.0-rc.6 依赖，解决创建或恢复会话时的 `session.events is not iterable`。升级后需重启 Harness。其他 Harness 版本尚未纳入兼容性验证。

## ⚙️ 配置

| 字段 | 默认 | 含义 |
|---|---|---|
| `mode` | `DISABLED` | `FULL` 实时导出；`FEEDBACK_ONLY` 记录反馈时才回放导出；`DISABLED` 什么都不构造 |
| `exporter.url` | — | 完整 OTLP traces 端点（`…/api/public/otel/v1/traces`），非 `DISABLED` 必填 |
| `exporter.timeoutMillis` | `10000` | 单请求超时 |
| `auth.publicKey` / `auth.secretKey` | — | Langfuse 项目密钥对（Basic auth），非 `DISABLED` 必填 |
| `processor` | `{}` | 原样透传给 `BatchSpanProcessor`；重试（有限退避，6 次）在 exporter 内 |
| `includeGenerationInput` | `false` | 导出 `langfuse.observation.input`（system prompt / 工具 schema / 模型 / 用户 prompt） |
| `maxAttributeChars` | `16384` | 单属性载荷上限，超长截断并打 `…[truncated]` 标记（canonical log 保留全量） |
| `shutdownTimeoutMillis` | `3000` | SDK 关停排空的截止时间 |
| `feedbackScoreName` | `user-feedback` | `/feedback` 推送的 score 名 |

## 🧭 Langfuse 里的呈现

| dsh 会话事件 | Langfuse 概念 |
|---|---|
| `turn/start` / `turn/end` | trace（`turn N`；错误结束 → ERROR 状态） |
| `step/start` + `request/header` + `assistant/message` | **generation**（`step T.S`）——模型/供应商/输出/`gen_ai.usage.*` |
| 内嵌 assistant stream 的首个 token | `langfuse.observation.completion_start_time`（TTFT） |
| `tool/call` + `tool/result` | tool span（入参→input，结果→output，`isError`→ERROR） |
| `user/message` | trace input |
| `feedback/record` | TEXT score，挂在最近一轮 turn trace |
| 子会话 turn | trace 链接到父会话 trace |
| `agent-error` ops 记录 | 异常事件 + ERROR 状态 |
| 其余事件（todo、plan、compaction…） | 开放 turn 上的时间点 span event |

关联属性用本包自有词汇（`dsh.turn_idx`、`dsh.step_idx`、`dsh.event_seq`…），多个遥测后端可共用一个 Langfuse 项目而不冲突。

## 🏗️ 工作原理

- **遥测 seam 后端**：harness 把一切模型可见内容记入 canonical session log；本插件实现 `SessionTelemetryBackend`（`@deepseek-ai/dsh-session-telemetry`），天然覆盖全部事件（含没见过的类型），并免费获得 seam 的同意语义与脱敏 waterfall
- **OTel SDK + 自定义 exporter**：`BasicTracerProvider` + `BatchSpanProcessor` 造 span，`@opentelemetry/otlp-transformer` 序列化，自定义 `SpanExporter` 以 `Content-Length` + 有限重试投递
- **折叠时间线**：`SessionTimeline` 把平铺记录流按 `(session.id, turn, step)` 折成 span 树；边界时间一律取记录自身时间戳——实时捕获与 canonical log 回放产出完全一致的树
- **at-most-once 交付**（继承自 seam）：丢失窗口=崩溃窗口；接收方用 `langfuse.session.id` + `dsh.turn_idx` + `dsh.event_seq` 关联

## 🧪 开发

```sh
pnpm run check   # biome + typecheck + vitest（单测 & seam 集成）+ 构建
pnpm run dsh:live -- --profile langfuse-verify   # 用 .env 里的 LANGFUSE_* 起一个真机 dsh
```

`dsh:live` 需要先 `cp .env.example .env` 并填好 Langfuse 配置；它只负责把 `.env` 注入环境变量后
spawn 全局 `dsh`，宿主需自带 `@deepseek-ai/dsh@>=0.2.2-rc.5 <0.3.0` 与本插件声明的 peer 包。

测试覆盖配置校验、折叠时间线、传输（`Content-Length` 存在、无 `Transfer-Encoding`、重试/退避）、score 推送，以及驱动真实 `SessionTelemetryCoordinator` 的全链路 seam 集成。

## 真实项目端到端验证（需凭证）

上文测试与安装冒烟都用本地 mock 收集端，只校验 wire-payload，不连接真实 Langfuse。要在真实项目上验证 trace 全链路，按下列步骤执行一次：

### 前置条件

- 一个可写入的 Langfuse 项目（Cloud 或自建），拿到 `pk-lf-…` / `sk-lf-…`，并确认 host（Cloud 用 `https://cloud.langfuse.com`，自建填自己的域名）。
- dsh 0.2.2-rc.5，插件已装进目标 profile；密钥经桌面端「可观测」设置页或环境变量注入，切勿写进 `cordis.yml`。

### 0. 验证「插件是否真的拦截并上报」（一键脚本）

手动 curl OTLP 只能证明 Langfuse 服务端能收，绕过了插件。若要验证**插件本身**会不会拦截会话事件、转成 span 并上报，用仓库自带的 live 测试（连本地 Langfuse，从 `.env` 读取配置）：

```sh
# 前置：Langfuse 已启动；插件目录已 cp .env.example .env 并填好 key
cd dsh-langfuse
pnpm run test:live
```

它实例化真实的 `DshLangfuseBackend` + cordis Context，喂入一段模拟会话（turn / step / assistant message），`shutdown` 排空后查 ClickHouse `events_core`，断言带本次唯一标记的 span 已落库。通过即证明「拦截 → 折叠成 span → OTLP 上报 → 落库」全链路工作。

该测试默认 `skip`，只有 `LANGFUSE_LIVE=1`（`test:live` 脚本经 `.env` 自动设置）时才运行，不污染常规 `pnpm test`。host 与 key 都来自 `.env`；换 Cloud 时把 `.env` 的 `LANGFUSE_HOST` 改成 Cloud 地址、填入对应 key 即可，脚本无需改动。

### 1. 无头校验（不启动会话）

```sh
export LANGFUSE_PUBLIC_KEY=pk-lf-...
export LANGFUSE_SECRET_KEY=sk-lf-...
dsh --profile web --dump-config | grep -A 20 "session-telemetry-langfuse"
```

确认三点：官方 `session-telemetry-otel` 已 `disabled: true`；`session-telemetry-langfuse` 已挂载且 `name: '@sduwall/dsh-langfuse'`；`exporter.url` 指向 `<host>/api/public/otel/v1/traces`、`mode` 为 `FULL`。有 key 即 `FULL`，无 key 则 `DISABLED`——若这里显示 `DISABLED` 说明密钥没注入到 dsh 进程。

### 2. 跑一轮真实会话

桌面端选好 profile（如需验证多租户再启用工作台），聊一轮，至少触发一次工具调用，结束时发一次 `/feedback`。span 由 `BatchSpanProcessor` 批量导出，会话关闭时排空，因此以会话正常结束为准。

### 3. Langfuse 里核对

| 期望看到 | 位置 | 对应事件 |
|---|---|---|
| 一棵以 `turn N` 为根的 trace 树 | Traces | `turn/start` + `turn/end` |
| `step T.S` generation，带模型 / token / TTFT | trace 内 observation | `step/start` + 首 token |
| tool span，入参与结果 | trace 内 observation | `tool/call` + `tool/result` |
| `user-feedback` TEXT score | trace 的 Scores | `/feedback` |
| metadata 过滤项 `profile` / `workspace_code` / `client_id` / `environment` | trace Filters | 宿主注入的 `DSH_*` |
| `environment` 形如 `wall@wall-web` | trace metadata | 与能力快照口径一致 |

### 故障排查

- **完全没有 trace**：先做第 1 步，十有八九是 `mode=DISABLED`（密钥没进 dsh 进程）或 `LANGFUSE_HOST` 指错区域。
- **`400 Failed to parse OTel JSON Trace`**：前置网关破坏了 chunked POST；本插件固定带 `Content-Length`，若仍出现说明有中间层重写了请求，检查自建实例的反向代理。
- **启用工作台后 trace 消失**：确认工作台 patch 里没有 `- id: session-telemetry-langfuse` + `disabled: true`。该 entry 属基础设施，已在桌面端 `INFRASTRUCTURE_ENTRY_IDS` 豁免，不参与白名单裁剪。
- **看不到 prompt / completion**：默认不导出，`LANGFUSE_INCLUDE_GENERATION_INPUT=1` 才开启。

## ⚠️ 限制

- 每个 context 只接受一个后端（自带 patch 已禁用官方 OTLP-logs 行）
- 子 agent 血缘仅同进程尽力而为（跨进程重启后父 trace id 未知）
- 无持久化投递（at-most-once）
- score 推送 fire-and-forget（失败只告警）

## 📄 License

[MIT](LICENSE)
