# @sduwall/dsh-wall-settings-bridge

[English](README.md) · 简体中文

DSH 插件共用的**设置桥**工具包：把「浏览器设置面板 ⇄ 宿主进程配置」这条链路上反复重写的样板抽出来，
供 `dsh-client-info`、`dsh-wall-notifier` 以及后续插件复用。本身不是 Cordis 插件，不注册任何入口，
只导出函数与常量。

[MIT](./LICENSE) · Node.js ≥ 20

## 解决什么问题

每个带设置面板的 DSH 插件都要做同一套事：起一个回环 HTTP 路由、只允许本机页面访问、
按 `revision` 做乐观并发、把 `apiKey` 一类的密钥在回传时抹掉、把 SSE 长连接维持在设置页生命周期内。
这些逻辑一旦各写一份，就会出现「A 插件校验了来源、B 插件没校验」「脱敏字段名单不一致」这类漂移。
本包把它们收敛成一份可测试的实现。

## 导出

工具函数：

| 导出 | 用途 |
| --- | --- |
| `isLoopbackRequest(req)` | 判断请求是否来自回环地址（含 `::1`、IPv4-mapped），设置页请求的第一道闸 |
| `sendJson(res, status, body)` | 统一的 JSON 响应（含 `Cache-Control: no-store`） |
| `readJsonBody(req, limit)` | 读请求体，兼容异步迭代与 `data`/`end` 两种请求对象风格，超限直接抛错 |
| `stripEmptySecrets(view, keys)` | 视图回传前抹掉空密钥占位（配合 `DEFAULT_SECRET_KEYS`） |
| `redactSecrets(view, keys)` | 无条件抹掉密钥字段，只回 `has<Key>` 之类的存在性标记 |
| `locateDescriptor(settings, key)` | 按运行时条目 id 定位 settings 描述符（0.2.x 世代） |
| `toWireView(descriptor, value)` | 描述符 + 当前值 → 前端视图（脱敏后） |
| `createGuard({ getSettings, loopbackOnly, method })` | 组合「方法白名单 + 回环校验 + 设置可用性」的守卫 |
| `createRouteGroup(...)` | 一组同前缀路由的注册与清理 |
| `createPresenceHandler({ attach, detach, keepAliveMs, streams, nextId })` | SSE 在线连接管理（保活定时器、卸载清理、连接计数） |
| `registerConfigBridge(ctx, opts)` | 注册整套桥路由，见下 |

常量：`DEFAULT_SECRET_KEYS`、`DEFAULT_BODY_LIMIT`、`SSE_KEEPALIVE_MS`。

## `registerConfigBridge`

```js
registerConfigBridge(ctx, {
  prefix: '/client-info',   // 路由前缀
  namespace: 'clientInfo',  // 事件 / 日志命名空间
  settingsKey: 'clientInfo',// settings 里的条目 key
  probe: true,              // 可选：注册 <prefix>/probe（后端连通性自检）
  notifyTest: true,         // 可选：注册 <prefix>/notify-test（通知通道自检）
  presence: { attach, detach }, // 可选：注册 GET <prefix>/presence（SSE）
})
```

注册出的路由：

- `POST <prefix>/describe` → `{ ok, revision, writable, view }`
- `POST <prefix>/mutate` → `{ ops: [{ op: 'set'|'unset', path, value }], expectedRevision }`
  - 只接受 `set` / `unset` 两种 op、单级 `path`；`expectedRevision` 不匹配返回冲突而不是静默覆盖
- 可选 `POST <prefix>/probe`、`POST <prefix>/notify-test`
- 可选 `GET <prefix>/presence`（SSE，`SSE_KEEPALIVE_MS` 保活）

所有路由默认只接受回环来源，非回环返回 `403 { ok: false, code: 'forbidden' }`。

## 使用方式

```bash
npm install @sduwall/dsh-wall-settings-bridge
```

插件侧典型写法（`dsh-client-info` / `dsh-wall-notifier` 的 `src/settings-bridge.js`、`src/ui-server.js` 即此形态）：

```js
import { registerConfigBridge, isLoopbackRequest } from '@sduwall/dsh-wall-settings-bridge'

registerConfigBridge(ctx, { prefix: '/client-info', namespace: 'clientInfo', settingsKey: 'clientInfo' })
```

## 本地开发

本包尚未发布到 npm 时，依赖它的插件用本地链接触达：

```powershell
# Windows（在插件目录内执行，指向本包目录）
New-Item -ItemType Junction -Path node_modules\@sduwall\dsh-wall-settings-bridge `
  -Target ..\..\dsh-wall-settings-bridge
```

```bash
# macOS / Linux
ln -s ../../dsh-wall-settings-bridge node_modules/@sduwall/dsh-wall-settings-bridge
```

跑测试：

```bash
npm test   # node tests/bridge.test.mjs
```

## 版本与兼容

本包不含插件入口，`dsh.compatibility` 只声明「调用方插件自行决定宿主版本」。
改动遵循 SemVer：新增导出 → minor；修改既有导出签名或默认行为 → major。
