# dsh-client-info

[English](README.md) · 简体中文

DSH（DeepSeek Harness）插件：在客户端会话生命周期内将客户端信息上报到 **dsh-manager** 服务端，
对接其三段式上报接口（LOGIN / HEARTBEAT / CLOSE）。

- **插件类型**：Cordis Bundle（npm 包）
- **依赖**：`@deepseek-ai/cordis`、`@deepseek-ai/dsh-settings`（peer，由 DSH 运行时提供）、`@deepseek-ai/schemastery`
- **运行环境**：Node.js ≥ 20（DSH 内置 Node ≥ 22）
- **硬依赖服务**：`timer`（`inject: ['timer']`，由 `dsh-base` 组合包提供）
- **可选服务**：`settings`（运行时改配置并热生效；缺失时按组合层配置工作）、
  `dshHomePath`（定位兜底 clientId 落盘目录；缺失时回退 `~/.dsh`）、
  `dshWallNotifier`（事件通知的发送能力，由 `dsh-wall-notifier` 插件提供；
  缺失时只是不发通知，上报照常）

## 服务端契约

对接 `dsh-manager-backend`，以其源码为准（`ReportController` / `ReportRequest` / `OidcTokenVerifier`）：

```
POST /api/v1/client/session/report
Content-Type: application/json;charset=UTF-8
Authorization: Bearer <OIDC access_token>
```

三条**必须遵守**的硬约束，违反会被后端直接拒绝：

1. **鉴权走 OIDC access_token**，请求头 `Authorization: Bearer <access_token>`，由后端
   `OidcTokenVerifier` 校验（RS256 + JWKS 验签，校验 `iss`/`aud`/`exp`/`sub`），没有静态共享 token。
   CLI/无界面场景下，插件走口令直登（`/password_login` + PKCE）换取令牌，再用 `refresh_token` 轮换；
   账号口令不落盘，仅在磁盘保存 refresh_token。令牌缺失/过期/验签不通过返回 `40101`。
2. **`clientId` 必须是硬件 MAC 地址**（后端 `MacUtils`），接受
   `AA:BB:CC:DD:EE:FF` / `AA-BB-CC-DD-EE-FF` / `AABBCCDDEEFF` 三种格式。
   其他形态（例如 UUID）一律 `40001`。
3. **`apiKey` 不是鉴权凭据**，只是请求体里的审计字段（落库用于追溯），可以留空。

响应一律 `HTTP 200` + `{ code, message, data }`，业务结果只看 `code`：

| code | 含义 | 插件行为 |
| --- | --- | --- |
| `0` | 成功 | 正常 |
| `40001` | 参数校验失败 | **不重试**，WARN 并提示检查 MAC / userIp / clientVersion |
| `40101` | 鉴权失败 | **不重试**，WARN 并提示核对 OIDC `issuer`/`clientId`/`username`/`password`，或令牌已过期/刷新失败 |
| `40401` | 会话不存在 | 自动补发一次 `LOGIN` 重建会话后重试本次上报 |
| `40402` | 模型不存在 | 与上报链路无关（模型管理接口），仅收录于常量表 |
| `50001` | 服务端内部错误 | 指数退避重试（默认 3 次） |

各上报类型的必填字段（后端分发层 + 各 Handler 校验）：

| 上报类型 | 触发时机 | 必填字段 |
| --- | --- | --- |
| `LOGIN` | 插件激活（DSH 启动/登录） | `reportType`、`clientId`(MAC)、`loginTime`、`reportTime`、`userIp`、`clientVersion` |
| `HEARTBEAT` | 周期心跳（默认 5 分钟） | 公共四项 + `clientVersion` |
| `CLOSE` | 插件卸载（DSH 正常关闭） | 公共四项 + `closeTime` |

### 在线时长（onlineDuration）

后端已改为**服务端计算**在线时长（`client.report.online-duration-source` 默认 `SERVER`）：
LOGIN/HEARTBEAT 取 `reportTime - loginTime`，CLOSE 取 `closeTime - loginTime`，
心跳超时兜底取 `lastHeartbeatTime - loginTime`。因此 `onlineDuration` 对客户端而言是
**可选字段**，默认模式下上报值被忽略；仅后端切到 `CLIENT` 时才采用上报值。
上报**负值**仍会被判 `40001`，故插件计算结果恒为非负。

插件用 `reportOnlineDuration`（默认 `true`）控制该字段取值：
开启时上报真实计算值，关闭时固定上报 `0`。

时间字段统一为 `Asia/Shanghai` 时区的 `yyyy-MM-dd HH:mm:ss`（对齐后端 `@JsonFormat`）。
`clientId + loginTime` 是会话唯一键（后端 `uk_client_login`），故 `loginTime` 在会话期内不变。

### 字段长度与截断

按后端表结构（`sql/20260820/tables.sql`）在客户端先行截断，避免 MySQL 报错或静默截断：
`clientId` 64、`apiKey` 128、`userId` 64、`userName` 128、`department` 128、`tenantId` 64、
`userIp` 45、`clientVersion` 32 字符；`exceptionInfo` 按 UTF-8 字节截断到 8KB（不切断多字节字符）。

### clientId 的解析顺序

1. 配置显式指定的 `clientId`（非法 MAC 会告警但**不静默改写**，便于发现配置错误）；
2. 本机非回环 IPv4 网卡的 MAC —— 同时取该网卡的 IP 作为 `userIp`，保证两者语义一致；
3. 探测不到可用 MAC（无网卡、全零 MAC 等）时生成 **locally-administered 伪 MAC**
   并持久化到 `$DSH_HOME/dsh-client-info.json`，保证跨重启稳定。

真实 MAC **不落盘**（其本身已稳定），只有兜底伪 MAC 需要持久化。

## 可靠性设计

### 不阻塞宿主生命周期

LOGIN 刻意**不**被 `apply` await：`apply` 的返回值决定 Cordis fiber 何时算激活完成，
若在此等待网络往返（含重试退避），服务端不可达时会把整个 DSH 启动阻塞满
`requestTimeout × maxAttempts`。插件保留该 promise，仅在卸载上报 CLOSE 前 await 它，
以保证后端先建会话、再收到关闭事件（避免 CLOSE 撞上 `40401`）。
所有上报失败都被 `ReportClient.send` 内部吞掉并降级为 WARN，不会让插件加载失败。

### 重试与会话自愈

- 网络异常、超时、`HTTP` 非 2xx、`50001` 按指数退避重试（`retryBaseDelay × 2^(n-1)`）。
- `40001` / `40101` 属请求本身不合法，重试无意义，立即失败并给出可执行提示。
- `HEARTBEAT` / `CLOSE` 收到 `40401` 时补发 `LOGIN` 重建会话再重试。
  后端默认开启 `client.report.tolerant-heartbeat-before-login`（心跳自动补建），
  但该开关**可以关掉**，此时客户端自愈是整段会话数据不丢的唯一保障。
  `LOGIN` 自身遇 `40401` 不递归补发，避免死循环。

### CLOSE 的平台边界（Windows）

`CLOSE` 依赖 Cordis 卸载回调，而 DSH 的进程级关闭挂在 `SIGTERM` / `SIGINT` 处理器上。
在 **Windows 上 `SIGTERM` 不可捕获**：被 `taskkill` / 任务管理器结束时进程会立即消失，
处理器不会运行，因此 `CLOSE` 不会发出（已实测确认，属平台限制而非插件缺陷）。

- 会正常发出 `CLOSE`：插件被停用/重载（HMR、patch 变更）、DSH 在进程内主动关闭。
- 不会发出 `CLOSE`：Windows 强制结束进程、崩溃、断电。

这类场景由服务端心跳超时（`client.report.timeout-threshold`，默认 15 分钟）兜底置 `TIMEOUT`。
所以请**不要**把 `CLOSE` 当作会话结束的唯一信号，服务端仍需保留超时兜底。

### 会话生命周期：跟随宿主进程还是浏览器窗口

`CLOSE` 的触发时机取决于 `sessionScope`：

- **`host`（默认）**：会话跟随 DSH **宿主进程**。只要进程活着，会话就一直存在；
  CLOSE 在宿主进程退出 / 插件被卸载时上报。这是最稳的语义，也兼容
  **无 GUI 的命令行 / headless 部署**——那种环境下根本没有人打开浏览器，
  若默认跟随窗口，会话将永远起不来。
- **`window`**：会话跟随**浏览器页面窗口**。打开一个 DSH 页面标签页就 LOGIN 并起心跳，
  **关掉该标签页即上报 CLOSE 并停心跳**，重新打开页面再 LOGIN。

> 浏览器版 DSH（GUI 跑在浏览器里）通常想要 `window` 语义：关掉标签页 = 用户离开，
> 于是就应该发一条 `CLOSE`。这跟「每次对话消息是否发送」完全是两件事——
> `window` 模式只控制**会话级**的 LOGIN/CLOSE 时机，与事件通知的开关互不影响。

**为什么用 SSE 长连接感知窗口，而不是让浏览器主动上报：**

浏览器端的 `beforeunload` + `sendBeacon` 在以下场景**根本不会发出**：崩溃、被强杀、
断网、系统休眠。而这些恰恰是最需要正确判定「用户已下线」的时刻。本插件改为
**在宿主侧维持一条 SSE 长连接**（`GET /api/dsh-client-info/presence`）来感知窗口存活——
连接由 TCP 层保活，标签页不论以何种方式消失，宿主侧响应流的 `close` 事件都会被触发，
从而驱动下线判定。浏览器端 bundle 在加载时即建立连接，不依赖用户打开设置页。

为吸收「刷新页面 = 断开再重连」，`window` 模式内置一段**宽限期**（`windowGraceSec`，默认 10 秒）：
最后一个页面关闭后并不立刻判离线，宽限期内只要有新连接接入就取消下线判定，
因此按一次 F5 不会产生一对多余的 CLOSE/LOGIN。多标签页场景下关掉其中一个也不算下线
（引用计数 > 0 即视为仍在线）。

在设置界面「上报参数」tab 里即可切换 `会话生命周期跟随` 与 `窗口宽限期（秒）`，
保存后即时生效，无需重启。

## 运行时可配置（推荐方式）

插件通过 DSH 的 `settings` 服务注册了 `dsh-client-info` 命名空间，因此
**`serverUrl` / OIDC 凭据等全部配置项都可以在运行时修改并立即生效，无需重启 DSH**。

编辑 `$DSH_HOME/settings.yaml`（默认 `~/.dsh/settings.yaml`）：

```yaml
dsh-client-info:
  serverUrl: http://your-dsh-manager:8080
  oidc:
    issuer: http://127.0.0.1:9000
    clientId: wall-harness-desk
    username: deskuser
    password: '********'
  userName: zhangsan
  department: 研发中心
  heartbeatInterval: 300
```

保存后 `dsh-settings-file` 会监听文档变更并热发布，插件随即按新配置生效：

- **改动 `enabled` / `serverUrl` / `oidc` / `clientId` / `heartbeatInterval`**：
  这些字段决定会话身份与节奏，插件会**先 CLOSE 旧会话再 LOGIN 新会话**，
  保证服务端不会残留一条永远在线的旧记录。
- **改动其他字段**（用户信息、`requestTimeout`、`maxAttempts`、`retryBaseDelay`、
  `reportOnClose`、`reportOnlineDuration`）：
  **就地热更新，会话保持不变**，避免用户改一次姓名就在服务端多出一条会话。

配置分三层解析（后者覆盖前者）：Schema 默认值 → cordis 组合层（`cordis.patch.yml`）→
`settings.yaml` 用户层。因此组合层适合放部署级默认值，用户层适合放随时可能变动的地址与凭据。
用户层的写入同样走上面这份 `Config` Schema 校验：填了非法值（例如
`heartbeatInterval: 1`）会被拒绝并保留上一个有效值，而不会让插件崩掉。

> **也可以在设置界面里改。** 插件提供了独立的「设置 → 客户端上报」页面
> （自建 loopback 配置桥，见下文「设置界面」），不必手动编辑 `settings.yaml`。
> DSH 官方「插件配置」页只渲染 `dsh-host-apiproxy` 中 `WEB_SETTINGS_NAMESPACES`
> 白名单内的命名空间，该白名单是包内硬编码常量，仓库外插件无法直接挂进去；
> 本插件因此走自建路由桥接（与 DSH 社区插件同款做法），并在设置页里完成
> 同样的 Schema 校验与热生效。

## 设置界面

插件注册了 `settings.section` 一级页面「客户端上报」，入口在 DSH 设置面板的
侧边导航（排在「模型」「Agent 预设」之后）。界面由浏览器端 bundle
（`lib/client.js`）渲染，通过宿主自建的回环配置桥读写配置：

- 路由前缀 `/api/dsh-client-info`（`describe` / `mutate` / `probe` / `notify-test`，以及
  `window` 模式下感知页面窗口存活的 SSE 长连接 `GET /presence`），
  只接受本机回环来源（`127.0.0.1` / `::1`），绑定 `0.0.0.0` 的部署下
  凭据也不会暴露给局域网。
- **凭据永不出网**：`oidc.password` / `apiKey` 走 `role('secret')`，`describe`
  只返回「已配置 / 未配置」，原文只在宿主进程内用于上报；磁盘仅保存 OIDC refresh_token，绝不保存账号口令。
- 写入按字段 `set` / `unset`，带 `revision` 乐观锁，编辑文件与界面并发修改
  不会被互相覆盖；校验失败与修订冲突返回 `ok:false`，界面保留草稿供修正。
- 「测试连接」用**已保存**的配置由宿主发起一次真实 `LOGIN`，把后端业务码
  原样交回界面（仅试一次，不等重试退避）。
- 「已覆盖」徽标表示该字段来自用户层覆盖而非部署默认值；清空文本框并保存
  即 `unset`，回落到部署层。

保存后与 `settings.yaml` 走同一条热生效路径：改 `serverUrl` / `oidc` 等
会话关键字段会先 `CLOSE` 再 `LOGIN`，改用户信息则就地热更新，不制造新会话。

> 限制：配置界面依赖本机浏览器访问 DSH 的 Web 服务（loopback 校验）。
> 通过远程地址访问 GUI 时无法保存配置，请改用 `$DSH_HOME/settings.yaml`。

### 与 Wall Harness Desk 客户端共存（重要）

`wall-deepseek-harness-desk`（品牌 Wall Harness Desk）**自带同一套会话上报**：启动时 `LOGIN`、
每 300 秒 `HEARTBEAT`、退出时 `CLOSE`，字段与本插件一致（`clientId` 取本机 MAC）。
所以同一台机器上「客户端 + 本插件」都开着时，管控端会收到两条在线会话（同 `clientId`、
不同 `loginTime`），在线台数虚高、离线判定也会互相打架。

**同一后端只允许一路上报，插件侧已强制互斥**：启动（以及第一次心跳）时读取客户端的
`cloud.json`（仅 `baseUrl` 与 `sessionReportEnabled` 两个字段，不碰凭据），判定规则是

| 条件 | 结果 |
| --- | --- |
| 读不到客户端配置（没装 / 没跑过） | 正常上报 |
| 客户端会话上报已关闭 | 正常上报 |
| 客户端指向另一个后端 | 正常上报（写的是不同台账） |
| 同后端 + 客户端会话上报开启 | **暂停上报**，设置页红色阻塞提示 |
| 客户端配置解析失败 | 正常上报（fail-open，不因读不懂新版配置就停摆） |

被挡住时的表现：不发 LOGIN、不发心跳、不发失败通知（这是配置冲突而非故障），只在宿主日志
打一条 WARN；设置页顶部出现红色提示，给出客户端配置文件路径、冲突后端地址与两步操作指引。
用户在客户端「设置 → 云端」关掉「上报在线会话」后，点提示里的 **「重新检测」**
（`POST /api/dsh-client-info/coexist-retry`）即可立刻建立会话，不用重启 DSH。
运行期间客户端被打开上报时，下一次心跳（最长 5 分钟）或下次打开设置页就会发现并自动收敛为下线。

> 客户端那侧的开关叫「上报在线会话」，与「发送匿名使用遥测」（`telemetry_enabled`，
> 走 `/api/v1/track`）**相互独立**：关掉会话上报不影响埋点。

反过来，如果只用客户端、不装本插件，就不需要动这个开关——两套实现只留一套即可。
客户端的 `cloud.json` 位置：Windows `%APPDATA%\com.sduwall.wall-deepseek-harness-desk\cloud.json`，
macOS `~/Library/Application Support/com.sduwall.wall-deepseek-harness-desk/cloud.json`，
Linux `$XDG_DATA_HOME/com.sduwall.wall-deepseek-harness-desk/cloud.json`。

## 事件通知

除上报之外，插件还能在生命周期事件发生时发邮件或消息（上线 / 心跳 / 下线 / 上报失败）。

**发送能力本身不在这里实现**，而是调用 `dsh-wall-notifier` 插件
注册的 Cordis 服务 `ctx.dshWallNotifier.sendMail / sendMessage`——邮件与消息通道
（SMTP、自建 HTTP 接口、企微 / 钉钉 / 飞书群机器人）全部在那边配置，本插件只负责
「什么时候发、发给谁、发什么」。两个插件是插件间通信的典型用法：Cordis 服务是
插件之间唯一的通信方式，MCP 工具只注册进 `ctx.tools`，别的插件拿不到。

```
dsh-client-info  ──ctx.dshWallNotifier.sendMail──▶  dsh-wall-notifier  ──▶ SMTP / HTTP / 群机器人
```

### 三个层次

| 层次 | 位置 | 说明 |
| --- | --- | --- |
| 通道与凭据 | dsh-wall-notifier 的设置 | SMTP 账号、webhook 地址、收件人白名单 |
| 触发条件 | 本插件设置页「事件通知」区 | 哪些事件发、走哪个通道、发给谁、冷却时间 |
| 事件源 | 本插件的上报链路 | LOGIN / HEARTBEAT / CLOSE 的成功与失败 |

### 事件

| 事件 | 触发时机 | 默认 |
| --- | --- | --- |
| `login` | LOGIN 上报成功（会话建立） | 开 |
| `heartbeat` | HEARTBEAT 上报成功 | **关**（5 分钟一封会刷屏） |
| `close` | CLOSE 上报成功（DSH 正常关闭 / 插件重载 / `window` 模式下关闭页面窗口） | 开 |
| `failure` | 任意上报失败（含 `serverUrl`/OIDC 凭据未配置） | 开 |

### 开关与限流

- **`notify.enabled` 是总开关，默认 `false`。** 关掉就一条都不发，上报链路不受影响。
  发送是**不可逆的外部副作用**，装上插件就开始往外发信是不可接受的。
- **连续失败阈值**（`failureStreak`，默认 2）：网络抖一下就发信，收件人很快就会
  忽略告警。只有**连续**失败达到阈值才发第一条，成功后计数清零。
- **同类事件冷却**（`minIntervalSec`，默认 300 秒）：同一事件的两次通知之间的
  最小间隔，各事件分别计时；`0` 表示不节流。心跳与失败都受它保护。
- **收件人留空**时不传 `to`，由 dsh-wall-notifier 的 `defaultRecipients` 兜底，
  便于把地址集中配在一处；填了则覆盖。

失败只在日志里留一条 WARN：通知是旁路，发不出去既不影响上报，也不阻塞 DSH 关闭。

### 可选依赖

没安装 dsh-wall-notifier 时插件照常上报，只是不发通知（不会加载失败）。
本插件**不**把它写进 `inject`——那会让它从「可选」变成硬依赖。
服务引用在**每次发送时**用 `ctx.get('dshWallNotifier')` 惰性读取：cordis 撤销
inject 子 fiber 的时机早于插件自身的卸载回调，若在接入时缓存引用，
下线通知（恰恰是最该发出去的那条）会在发出前被清空。

> **收件人白名单的边界**：dsh-wall-notifier 的 `policy`（`allowedTargets` /
> `allowedDomains` / `allowExternal`）只作用于它注册给**模型**的工具，
> 插件间通过服务调用时由调用方自己负责。本插件的收件人是管理员在设置页里
> 填的部署配置，不经过模型，因此不再二次校验。

### 在设置页里验证

设置页「事件通知」区底部的**「发送测试通知」**会按当前配置真的发一条消息。
它是用户显式点击的动作，因此不受总开关限制（否则无从验证通道配得对不对），
但**自动事件严格受开关与冷却约束**。结果由宿主发起、回传业务结论，
凭据不经过浏览器。

## 安装

```bash
dsh plugin --profile <profile> add ./dsh-client-info
```

`dsh plugin` 会转发给 pnpm，并在安装成功后自动把声明了 `dsh.bundle` 的依赖追加进
`dsh.profile.bundles` 层列表。

出厂默认 `serverUrl` / OIDC 凭据为空，此时插件正常加载但只打印一条 WARN 并跳过全部上报，
因此安装本身不会产生任何对外请求，也不会拖慢启动。

### 依赖版本兼容性（已真机验证）

宿主需提供 `cordis` 与 `@deepseek-ai/dsh-settings`：

| 依赖 | 声明范围 | 说明 |
| --- | --- | --- |
| `@deepseek-ai/dsh`（宿主） | `>=0.2.2-rc.5 <0.3.0` | 基线 `0.2.2-rc.5`；更高版本须真机验证后再登记 |
| `@deepseek-ai/cordis` | `^4.1.0` | 基线锁定 `~4.1.0`，已实测 4.1.0 / 4.2.0-alpha.1~3 |
| `@deepseek-ai/dsh-settings` | `>=0.2.2-rc.5 <0.3.0` | 已实测 0.2.2-rc.5 / 0.2.3-alpha.1~3，均为 `volatile-config` 世代、契约一致 |

`0.2.2-rc.5` 是**统一初始基线**（该版本锁定 cordis `~4.1.0`、cordis-plugin-loader `~1.1.0`、
dsh-settings 与其余 `@deepseek-ai/dsh-*` 均 `0.2.2-rc.5`、schemastery `~3.19.0`）。
`package.json` 的 `verifiedDshVersions` **只登记做过插件级真机验证的宿主版本**，当前只有基线本身；
验证器另外负责「peer 范围内每个已发布版本的契约探测」，两者不是一回事。

本仓自带共享验证器，会把声明范围内的每个已发布版本真实 `npm install` 到缓存目录再 import、
核对契约指纹（本次 2026-12-05 全量跑通 8 个包共 32 个版本）：

```bash
node scripts/verify-dsh-env.mjs            # 增量，命中 dsh-check-env/ 缓存
node scripts/verify-dsh-env.mjs --all      # 忽略缓存，全量重验
# 复用别的仓已有的缓存（避免重复下载）
DSH_CHECK_ENV_DIR=/path/to/dsh-check-env node scripts/verify-dsh-env.mjs
```

`dsh-check-env/` 是验证缓存，已加入 `.gitignore`，不进版本库。宿主升到比基线更高的版本时：
先跑上面命令确认绿，再把该版本补进 `verifiedDshVersions` —— 不要手写「已验证」。

## 配置

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `serverUrl` | `''` | 服务端地址（不含路径），如 `http://localhost:8080`；**留空则整体跳过上报** |
| `oidc.issuer` | `http://127.0.0.1:9000` | OIDC IdP 签发方；从 `<issuer>/.well-known/openid-configuration` 拉取发现文档 |
| `oidc.clientId` | `wall-harness-desk` | 已注册的公开客户端 ID（PKCE 公开客户端，无 secret） |
| `oidc.username` | `''` | 口令直登所用账号（CLI/无界面登录）；**留空则整体跳过上报** |
| `oidc.password` | `''` | 账号口令（`role('secret')`，不落盘；磁盘仅保存 refresh_token） |
| `apiKey` | `''` | 上报携带的 API Key，**仅落库审计、不参与鉴权**，可留空 |
| `clientId` | `''` | 客户端唯一标识，**必须是 MAC 地址**；留空自动探测本机网卡 MAC |
| `userId` / `userName` / `department` / `tenantId` | `''` | 用户/组织信息（上报携带） |
| `clientVersion` | `''` | 客户端版本号；留空取插件版本号 |
| `heartbeatInterval` | `300` | 心跳间隔（秒，≥10），建议与后端 `client.report.heartbeat-interval` 对齐 |
| `requestTimeout` | `5000` | 单次上报超时（毫秒） |
| `maxAttempts` | `3` | 单次上报最大尝试次数（含首次，1–10） |
| `retryBaseDelay` | `1000` | 重试基础退避（毫秒，指数退避） |
| `reportOnClose` | `true` | 插件卸载时上报 CLOSE |
| `reportOnlineDuration` | `true` | 是否上报真实在线时长；`false` 时 `onlineDuration` 固定为 `0`（后端默认自行计算，忽略该值） |
| `sessionScope` | `host` | 会话生命周期跟随对象：`host` 跟随宿主进程（进程退出 / 插件重载时上报 CLOSE，兼容无 GUI 的命令行 / headless 部署）；`window` 跟随浏览器页面——**关闭 DSH 页面标签页即视为用户离开，上报 CLOSE 并停心跳，重新打开页面再 LOGIN**。浏览器版 DSH 选 `window` 即「关掉标签页 = 用户下线」 |
| `windowGraceSec` | `10` | `sessionScope=window` 时，最后一个页面关闭后等待多少秒才判定下线（1–600）。防止刷新页面（SSE 断开再重连）被误判为离线 |
| `notify.enabled` | `false` | 事件通知总开关；**关闭则一条都不发** |
| `notify.events.*` | 见上表 | `login` / `heartbeat` / `close` / `failure` 四个事件各自的开关 |
| `notify.channel` | `mail` | `mail` 邮件 / `im` 消息 / `both` 两者都发 |
| `notify.failureStreak` | `2` | 连续失败几次才发第一条失败告警（≥1） |
| `notify.minIntervalSec` | `300` | 同类事件两次通知的最小间隔（秒）；`0` 不节流 |
| `notify.subjectPrefix` | `[DSH]` | 邮件/消息主题前缀 |
| `notify.mail.to` / `notify.im.to` | `[]` | 收件人；**留空则用 dsh-wall-notifier 的 `defaultRecipients`** |

部署时把**部署级默认值**写在 profile 自己的 `cordis.patch.yml`
（`$DSH_HOME/profiles/<profile>/cordis.patch.yml`），而不是本包内的 `cordis.patch.yml`
（后者属于 npm 包，升级会被覆盖）。profile 层在 bundle 层之后应用，因此按 `id` 覆盖即可。
**随时可能变动的地址与凭据建议放 `settings.yaml`（见上文「运行时可配置」），改完即时生效。**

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
    apiKey: ak-prod-001             # 可选，仅审计
    userId: u1001
    userName: zhangsan
    department: 研发中心
    tenantId: t_001
    heartbeatInterval: 300
    requestTimeout: 5000
    maxAttempts: 3
    retryBaseDelay: 1000
    reportOnClose: true
    reportOnlineDuration: true
    notify:
      enabled: false          # 默认关闭；在设置页打开即可，无需改这里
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
      im: { to: [] }          # 群机器人通道下可留空
```

> 注意：patch 会**整体替换**被命中行的 `config`，所以覆盖时要把需要的键全部写出。

## 开发与测试

```bash
pnpm test
# 等价于
node tests/report-client.test.mjs && node tests/oidc-client.test.mjs \
  && node tests/notify.test.mjs && node tests/settings-bridge.test.mjs \
  && node tests/desk-coexist.test.mjs && node tests/client-bundle.test.mjs \
  && node tests/client-render.test.mjs && node tests/lifecycle.smoke.mjs
```

测试直接运行文件（避免 `node --test` 在受限沙箱下的子进程限制）。
本地需让 `@deepseek-ai/cordis`、`@deepseek-ai/cordis-plugin-timer`、`@deepseek-ai/dsh-home-paths`、
`@deepseek-ai/schemastery`、`@deepseek-ai/dsh-host-webserver` 可解析（可将
`node_modules/@deepseek-ai` 目录联结到 DSH 安装自带的运行时）。

测试的意图：

- **单元测试**：payload 构建、MAC 校验（用后端 `MacUtils` 的等价正则**交叉验证**）、
  列宽与 8KB 截断、重试与 `40401` 自愈、超时中止。
- **配置桥测试**：凭据脱敏（secret 原文永不回传）、回环来源限制、ops 白名单、
  修订冲突拒绝、只读存储与 Schema 约束在桥上同样生效。
- **客户端 bundle 测试**：在 VM 沙箱里执行浏览器 bundle，验证 `__ModuleLoader__`
  握手 id、`inject`（缺了 `slots`，bundle 会在真实运行时 FAILED）与
  `settings.section` 槽位注册。它**只做握手与导出契约，不执行组件函数**。
- **客户端渲染测试**：用一个迷你 React（约 100 行）真正渲染 `ClientInfoSection`
  与 `NotifyPanel`，并**强制执行「同一组件两次渲染的 Hook 数量必须一致」**——
  即 React #310 / #300 的判定条件。加它的直接原因：曾把 `useState` 写在
  `loading` / `unavailable` 两个提前 `return` 之后，全套测试照样全绿，
  用户打开设置页却是整块白屏（slot entry crashed）。
  用例覆盖 loading→ready 的状态跃迁、三个 tab 的切换、跨 tab 草稿保持、
  配置桥不可用时的降级渲染。
- **事件通知测试**：总开关关闭时不发、事件未勾选不发、连续失败阈值、
  同类事件冷却、通道选择、收件人留空时省略 `to`、发送实现抛异常只降级为 WARN。
  刻意覆盖「不发」的分支：刷屏比漏报更让人反感，而「不发时状态也要推进」
  是阈值与冷却能生效的前提。
- **生命周期冒烟测试**（含通知集成）：在**真实 Cordis 上下文**中驱动插件，mock OIDC IdP（发现文档 / 口令直登 / 令牌兑换）与 mock 服务端复刻后端的
  Bearer 校验、MAC 校验与各类型必填校验。刻意不使用手写 mock `ctx`——mock 会凭空提供
  `ctx.baseDir`、`ctx.setInterval` 等 DSH 并不暴露的属性，从而掩盖「插件在真实运行时
  直接加载失败」这类致命缺陷。其中一条用例专门断言服务端不可达时激活耗时不被拖慢。
  通知部分 `provide` 一个假的 `dshWallNotifier` 服务，验证**插件间服务通道**接对了——
  服务名、调用签名、事件时机，以及未安装该插件时上报链路照常工作。

## 目录结构

```
dsh-client-info/
├── package.json          # 插件包声明（dsh.bundle.patch → cordis.patch.yml，dsh.client → 浏览器 bundle）
├── cordis.patch.yml      # Bundle 配置入口（插件条目与默认配置，出厂惰性）
├── lib/
│   └── client.js         # 浏览器端 bundle：设置界面「客户端上报」页面，分「基础配置 / 上报参数 / 事件通知」三个 tab
├── src/
│   ├── index.js          # Cordis 插件入口：Config Schema + LOGIN/HEARTBEAT/CLOSE 生命周期 + 事件通知接线
│   ├── report-client.js  # 上报核心：payload 构建/截断、重试与自愈、MAC 与 IP 探测、时间格式化
│   ├── oidc-client.js   # OIDC 会话：发现文档、口令直登/PKCE、令牌兑换与 refresh_token 轮换、凭据落盘（仅 refresh_token）
│   ├── notifier.js       # 事件通知：开关/阈值/冷却判定、通知正文渲染、调用 dshWallNotifier 服务
│   ├── presence.js       # 窗口在线追踪：SSE 连接引用计数 + 宽限期（纯逻辑，可单测）
│   └── settings-bridge.js# 回环配置桥路由：describe / mutate / probe / notify-test / presence(SSE)，凭据脱敏与来源校验
└── tests/                # 纯函数单元测试 + 配置桥/bundle 契约 + 界面渲染（Hook 规则）+ 真实 Cordis 生命周期冒烟测试
```

## 许可证

[MIT](./LICENSE)，版权归 sduwall。
