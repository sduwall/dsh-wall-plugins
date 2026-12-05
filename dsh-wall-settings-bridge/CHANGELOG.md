# Changelog

本包遵循 [Semantic Versioning](https://semver.org/spec/v2.0.0.html)。

## 0.1.2

- `dsh.compatibility` 随生态统一到基线 `0.2.2-rc.5`：新增 `baselineDsh` /
  `dsh: ">=0.2.2-rc.5 <0.3.0"` / `verifiedDshVersions: ["0.2.2-rc.5"]`，替换旧的
  `>=0.1.2-alpha` 写法。本包仍无 Cordis 入口，接口未变。

## 0.1.1

- `registerConfigBridge` 新增可选 `describeExtras()`：返回值以 `runtime` 字段随
  `POST <prefix>/describe` 一并返回，供插件把「运行时状态」与「配置视图」分开传给设置页
  （首个使用者是 `dsh-client-info` 的「与客户端上报冲突」提示）。不传该选项时响应与 0.1.0 完全一致。

## 0.1.0

首个版本，从 `dsh-client-info` 的 `settings-bridge.js` 与 `dsh-wall-notifier` 的 `ui-server.js` 中抽出。

- `isLoopbackRequest` / `sendJson` / `readJsonBody`（兼容异步迭代与 `data`+`end` 两种请求对象）。
- `stripEmptySecrets` / `redactSecrets`，配 `DEFAULT_SECRET_KEYS`。
- `locateDescriptor` / `toWireView`：按运行时条目 id 定位描述符并生成脱敏视图。
- `createGuard` / `createRouteGroup` / `createPresenceHandler`：方法白名单、路由分组、SSE 在线连接管理。
- `registerConfigBridge`：一次注册 `describe` / `mutate`（`set`/`unset` + `expectedRevision`）、
  可选 `probe` / `notify-test` / `presence(SSE)`，默认仅回环来源可用。
- 修掉 SSE 流卸载只 `end()` 不清保活定时器导致进程挂住的问题：改为 `Map<res, release>`，
  卸载时先 `release()` 再 `end()`。
- `tests/bridge.test.mjs`：46 条断言。
