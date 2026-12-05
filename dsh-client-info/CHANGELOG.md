# Changelog

本插件遵循 [Semantic Versioning](https://semver.org/spec/v2.0.0.html)。

## Unreleased

- 补齐开源元信息（author / repository / license / keywords / publishConfig）。
- 新增 `dsh.compatibility`：cordis `^4.0.5 || ^4.1.0 || ^4.2.0-alpha.2` 与
  dsh-settings `>=0.2.1-rc.5 <0.2.4` 范围内全部 17 个已发布版本，经 dsh-plugins 仓共享
  验证器（`pnpm verify:env`）真机安装 + import + 契约探测通过。

## 0.1.0

- 客户端会话生命周期上报：LOGIN / HEARTBEAT / CLOSE 三段式对接 `dsh-manager-backend`。
- 配置分三 tab：基础配置 / 上报参数 / 事件通知；支持设置页热更新（volatile 配置）。
- 事件通知：login / heartbeat / close / failure，通过 `dsh-wall-notifier` 的
  `sendMail` / `sendMessage` service 发送（可选依赖，缺失时不影响上报）。
- 双代 settings API 兼容探测：`detectSettingsApi` 识别 0.1.x `installSection`
  与 0.1.7+ / 0.2.x `volatile-config`；peerDependencies 承诺 0.2.x 范围。
- MAC / IP 探测、请求重试与自愈、凭据脱敏的本地配置桥路由。
