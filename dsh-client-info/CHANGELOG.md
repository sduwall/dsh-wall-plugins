# Changelog

本插件遵循 [Semantic Versioning](https://semver.org/spec/v2.0.0.html)。

## Unreleased

- **鉴权模型由静态共享 Token 切换为 OIDC**：后端 `ReportController` 已切到 `OidcTokenVerifier`
  （RS256 + JWKS 验签，校验 `iss`/`aud`/`exp`/`sub`），不再接受静态 Bearer token。
  插件新增 `src/oidc-client.js`：拉取 discovery 文档、走口令直登（`/password_login` + PKCE S256）
  换取令牌，用 `refresh_token` 轮换；refresh 失效回退直登，无凭据时返回 null 不阻断宿主。
- 配置 Schema 移除顶层 `token`，改为 `oidc` 段（`issuer` / `clientId` / `username` / `password`）；
  账号口令不落盘，磁盘仅保存 refresh_token（`$DSH_HOME/dsh-client-info-oidc.json`）。
- 新增 `tests/oidc-client.test.mjs`（PKCE / discovery / 落盘不落口令 / 内存复用 / refresh 优先 /
  失败回退 / 无凭据 null / 并发去重 / logout）；生命周期冒烟测试补 mock OIDC IdP 端点。
- 真机加载修复：`cordis.patch.yml` 条目 `name` 由非作用域短名 `dsh-client-info` 改为
  scoped 包名 `@sduwall/dsh-client-info`；此前真实宿主按短名解析包会报 `ERR_MODULE_NOT_FOUND`，
  插件无法激活。

## 0.1.3

- **DSH 兼容基线统一到 `0.2.2-rc.5`**：`dsh.compatibility` 新增 `baselineDsh`，
  `dsh` 收紧为 `>=0.2.2-rc.5 <0.3.0`；peer 依赖改为 cordis `^4.1.0`、
  dsh-settings `>=0.2.2-rc.5 <0.3.0`；devDependencies 钉死 `0.2.2-rc.5`。
- 修正 `verifiedDshVersions` 里的数据错误：此前误把 cordis 版本号（4.0.5~4.2.0-alpha.2）
  当 DSH 宿主版本登记；现在该字段只登记做过插件级真机验证的宿主版本（当前仅基线）。
- schemastery 升 `^3.19.0`（基线锁定的版本线）。
- 兼容性复验改用仓内共享验证器 `scripts/verify-dsh-env.mjs`（真实安装 + import + 契约探测，
  缓存 `dsh-check-env/`），本次 8 个包 32 个版本全部通过。

## 0.1.2

- **与 Wall Harness Desk 客户端强制互斥**：启动与每次心跳前读取客户端 `cloud.json`
  （只取 `baseUrl` / `sessionReportEnabled`），同后端且客户端会话上报开启时暂停上报，
  避免同机出现两条在线会话；读不到配置、后端不同、解析失败都不阻塞（fail-open）。
- 新增 `POST /api/dsh-client-info/coexist-retry`：客户端关掉上报后点「重新检测」即刻建会话，
  不必重启 DSH；运行期客户端打开上报时，下一次心跳或打开设置页即自动收敛为下线。
- 设置页顶部提示改为动态：冲突时红色阻塞块（含客户端配置路径、冲突后端、操作指引），
  否则保留黄色常驻提醒。
- 依赖 `@sduwall/dsh-wall-settings-bridge@^0.1.1` 的 `describeExtras` 传递运行时状态。
- 新增 `tests/desk-coexist.test.mjs`（16 条）与两条渲染回归（阻塞块 + 常驻提醒）。

## 0.1.1

- 设置桥改为依赖共享包 `@sduwall/dsh-wall-settings-bridge`：`src/settings-bridge.js` 只剩
  `BRIDGE_PREFIX` / `BRIDGE_NAMESPACE` 与一层转发，回环校验、JSON 收发、脱敏、`describe`/`mutate`
  路由、SSE presence 全部由共享包提供（行为不变，`tests/settings-bridge.test.mjs` 19 条断言仍覆盖原契约）。
- 设置页顶部新增共存提醒：启用本插件后应在 Wall Harness Desk「设置 → 云端」关闭「上报在线会话」，
  否则客户端与本插件会各发一路 LOGIN/心跳/CLOSE，同一台机器被算成两条在线会话；
  该开关与「发送匿名使用遥测」独立，关闭不影响 `/api/v1/track` 埋点。

## 0.1.0

- 客户端会话生命周期上报：LOGIN / HEARTBEAT / CLOSE 三段式对接 `dsh-manager-backend`。
- 配置分三 tab：基础配置 / 上报参数 / 事件通知；支持设置页热更新（volatile 配置）。
- 事件通知：login / heartbeat / close / failure，通过 `dsh-wall-notifier` 的
  `sendMail` / `sendMessage` service 发送（可选依赖，缺失时不影响上报）。
- 双代 settings API 兼容探测：`detectSettingsApi` 识别 0.1.x `installSection`
  与 0.1.7+ / 0.2.x `volatile-config`；peerDependencies 承诺 0.2.x 范围。
- MAC / IP 探测、请求重试与自愈、凭据脱敏的本地配置桥路由。
