# Changelog

本插件遵循 [Semantic Versioning](https://semver.org/spec/v2.0.0.html)。

## 0.2.2

- **DSH 兼容基线统一到 `0.2.2-rc.5`**：`dsh.compatibility` 新增 `baselineDsh` / `verifiedDshVersions`，
  `dsh` 收紧为 `>=0.2.2-rc.5 <0.3.0`；peer 改为 cordis `^4.1.0`、cordis-plugin-loader `^1.1.0`、
  dsh-settings / dsh-tools / dsh-host-webserver 均 `>=0.2.2-rc.5 <0.3.0`；devDeps 钉死 `0.2.2-rc.5`。
  0.1.x 的 `installSettingsSection` 世代退出 peer 范围（源码探测兜底保留，不再承诺支持）。
- 补齐开源元信息：`homepage` / `repository` / `bugs` / `keywords`，`files` 带上 `CHANGELOG.md`，
  目录内补 `LICENSE`（MIT）。
- schemastery 升 `^3.19.0`。
- `verify:dsh` 改指向仓内共享验证器 `scripts/verify-dsh-env.mjs`；删除只认 0.1.2~0.1.6 世代的
  `scripts/verify-dsh-versions.mjs`。

## 0.2.1

- 设置面板 UI 服务改为复用共享包 `@sduwall/dsh-wall-settings-bridge`：路由分组、JSON 收发、
  请求体解析、空密钥抹除统一由共享包提供，HTTP 契约保持不变
  （`GET`/`PUT /api/config`、`POST /api/test`、`GET /api/verify`）。
- 新增回环来源校验：非本机来源访问上述接口一律返回 `403 { ok: false, code: 'forbidden' }`，
  此前只靠端口只监听 `127.0.0.1` 兜底。
- `tests/ui.test.mjs` 补齐来源校验用例（20 条断言）。

## 0.2.0

- 迁入 `dsh-wall-plugins` 仓（原独立仓库 `gitee.com/sduwall/dsh-wall-notifier`，`git subtree` 保留原历史）。
- 通道自检、收件人默认值、policy 约束与 `notify_email` / `notify_message` 工具维持原有行为。
