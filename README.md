# dsh-wall-plugins

[English](README.en.md) · 简体中文

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

wall 侧自研或 fork 的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）插件集合。
每个插件都是独立 npm 包，保留自己的 `package.json` 与构建脚本；仓库根用 pnpm workspace 统一安装，
内部共享包在仓内本地链接，各插件仍可单独发版、单独打 tag。

[MIT](./LICENSE) · Node.js ≥ 22 · 适配 DSH `0.2.2-rc.5` 起（统一初始基线）

代码在 GitHub 与 Gitee 双平台等权维护：[GitHub](https://github.com/sduwall/dsh-wall-plugins) · [Gitee](https://gitee.com/sduwall/dsh-wall-plugins)。

## 插件

| 插件 | npm 包 | 说明 | 适配 |
| --- | --- | --- | --- |
| [dsh-langfuse](./dsh-langfuse) | `@sduwall/dsh-langfuse` | Langfuse LLM 可观测：每会话一棵 OTel trace 树，带 Profile / 工作台 / clientId 多租户上下文、反馈打分、子 agent 血缘 | cordis `^4.1.0`、dsh `>=0.2.2-rc.5 <0.3.0` |
| [dsh-client-info](./dsh-client-info) | `@sduwall/dsh-client-info` | 客户端信息上报：按 LOGIN / HEARTBEAT / CLOSE 上报到 dsh-manager，带设置面板与事件通知 | cordis `^4.1.0`、dsh-settings `>=0.2.2-rc.5 <0.3.0` |
| [dsh-wall-notifier](./dsh-wall-notifier) | `@sduwall/dsh-wall-notifier` | 内网邮件 / 消息发送：既是供其他插件调用的 Cordis 服务，也注册为模型工具；带设置面板与通道自检 | cordis `^4.1.0`、dsh `>=0.2.2-rc.5 <0.3.0` |
| [dsh-wall-settings-bridge](./dsh-wall-settings-bridge) | `@sduwall/dsh-wall-settings-bridge` | **内部共享包**，不是插件：回环校验、JSON 收发、密钥脱敏、`describe`/`mutate` 路由、SSE presence，供带设置面板的插件复用 | 不含插件入口，基线随生态统一为 `0.2.2-rc.5` |

`dsh-wall-settings-bridge` 没有 Cordis 入口、不会被装进 profile，只作为上面两个插件的依赖存在：
`dsh-client-info` 的 `src/settings-bridge.js` 与 `dsh-wall-notifier` 的 `src/ui-server.js` 都是它的薄适配层。
新增带设置页的插件时优先复用它，别再把回环校验、脱敏、`revision` 对账重写一遍。

`dsh-client-info` 原在 `dsh-plugins` monorepo 内维护、`dsh-wall-notifier` 原在独立仓库
`gitee.com/sduwall/dsh-wall-notifier` 维护，两者现均以 `git subtree` 整体迁入本仓（保留原提交历史）。
`dsh-wall-mcp-manager` 仍在独立仓库，`dsh-wall-mdb-manager` 留在 `dsh-plugins` monorepo，
后续需要统一时同样用 `git subtree` 迁入。

## 安装

插件装进宿主 profile，由 `dsh plugin` 接管依赖并自动把声明了 `dsh.bundle` 的包追加进 profile 的 bundles 层列表，
重启宿主生效：

```bash
dsh plugin --profile <profile> add @sduwall/dsh-langfuse
dsh plugin --profile <profile> add @sduwall/dsh-client-info
dsh plugin --profile <profile> add @sduwall/dsh-wall-notifier
```

也可以先在本地 clone 后按路径安装：`dsh plugin --profile <profile> add ./dsh-client-info`。
各插件的配置项、兼容范围、真机验证结果见对应目录下的 README。

## 目录约定

- 一个插件一个子目录，`package.json` 的 `name` 即发布包名，`files` 只放运行时需要的东西。
- 包管理器统一使用 **pnpm 11**，依赖在仓库根一次性安装，锁文件统一为根目录的 `pnpm-lock.yaml`。
- `dsh.compatibility` 记录真机验证过的宿主版本，升级宿主后请同步复验。
- `dist/`、`node_modules/`、`*.tgz`、`.env` 一律不入库（见 `.gitignore`）。

## 本地验证

```bash
node scripts/check-all.mjs                 # 逐个插件跑各自的 check / test
node scripts/check-all.mjs dsh-client-info # 只跑一个
```

兼容性真机验证（把 `dsh.compatibility` 声明范围内的每个已发布版本真实装进缓存再 import + 契约探测）：

```bash
# 默认缓存在本仓 dsh-check-env/；跨仓复用已有缓存可指过去，避免重复下载
DSH_CHECK_ENV_DIR=/path/to/dsh-check-env node scripts/verify-dsh-env.mjs
node scripts/verify-dsh-env.mjs --all      # 忽略 state.json，全量重验
node scripts/verify-dsh-env.mjs --json     # 机器可读，供 CI / 文档引用
```

```powershell
# Windows
$env:DSH_CHECK_ENV_DIR="D:\cache\dsh-check-env"; node scripts\verify-dsh-env.mjs
```

退出码 `0` = 声明范围内可安装的版本全部兼容，`1` = 有版本契约不兼容，`2` = 网络/环境错误。
上游发布不完整的版本（依赖在 registry 上缺失、装不上）单列为 `UNAVAILABLE`，不计入不兼容，但也不能登记为已验证。

**基线口径**：所有插件的 `baselineDsh` 统一为 `0.2.2-rc.5`（该版本锁定 cordis `~4.1.0`、cordis-plugin-loader `~1.1.0`、
dsh-settings 及各 `dsh-*` 包均 `0.2.2-rc.5`、schemastery `~3.19.0`）。比基线更高的版本，先跑上面的验证器，
通过后再把版本补进对应 `package.json` 的 `verifiedDshVersions` —— 不要手写「已验证」。

单独跑（先在根目录装齐 workspace 依赖，再按包过滤执行）：

```bash
pnpm install                                   # 根目录一次装齐全部包（内部共享包本地链接）
pnpm --filter dsh-langfuse run check
pnpm --filter dsh-client-info test
pnpm --filter dsh-wall-notifier run check
pnpm --filter dsh-wall-settings-bridge test
```

**共享包的解析与发布前提**：`dsh-client-info` / `dsh-wall-notifier` 在 `package.json` 里以
`"@sduwall/dsh-wall-settings-bridge": "workspace:^"` 声明依赖，仓内由 pnpm workspace 自动链接到
`dsh-wall-settings-bridge/` 子目录，无需手动建 Junction / symlink。`workspace:^` 只在本仓开发与 CI 安装时生效；
执行 `pnpm publish` 时 pnpm 会把它改写为实际版本范围（如 `^0.1.2`）。下游 `dsh plugin add` 走 pnpm 安装插件包时，
会自动下载其 `dependencies`——因此 **bridge 必须先发布到与插件相同的 registry**，否则下游解析不到它。
发布顺序见文末「远端与发布」。

## 新增插件

在仓库根目录新建子目录，插件自行维护 `package.json`（锁文件由根 workspace 统一生成）。最低要求（完整包元信息、`LICENSE`、
`CHANGELOG.md`、`dsh.compatibility`、可跑通的 `test`）见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 贡献与安全

- 提交前读 [CONTRIBUTING.md](./CONTRIBUTING.md)：目录约定、提交格式、fork 规则、发版流程。
- 社区交流规范见 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)。
- 安全问题按 [SECURITY.md](./SECURITY.md) 私下反馈，不要在 Issue 里贴 token、Webhook、MAC 地址。

## 许可证

[MIT](./LICENSE)。`dsh-langfuse` fork 自 `TtTRz/dsh-langfuse`（MIT），其目录下的 `LICENSE` 保留上游署名；
其余插件版权归 sduwall。各插件目录下的 `LICENSE` 为最终依据。

各插件的运行时/构建依赖、版本、用途与许可证（含 `@deepseek-ai/*` SDK 的归属说明）见 [DEPENDENCIES.md](./DEPENDENCIES.md)。

## 远端与发布

GitHub 与 Gitee 双平台等权维护（`origin` 指向 Gitee，`github` 指向 GitHub）：

```bash
git remote add origin https://gitee.com/sduwall/dsh-wall-plugins.git   # 若尚未添加
git remote add github git@github.com:sduwall/dsh-wall-plugins.git     # 若尚未添加
git push origin main
git push github main
```

发布按插件单独进行：`cd dsh-<名字> && pnpm version <major|minor|patch> && pnpm publish`，
并打 `dsh-<名字>@<version>` 形式的 tag 便于追溯。

**发布顺序**：先发 `@sduwall/dsh-wall-settings-bridge`，再发依赖它的 `@sduwall/dsh-client-info` / `@sduwall/dsh-wall-notifier`。
共享包改了接口要先升 minor、发版，再回头把插件的依赖范围提上去；共享包只修内部实现时可只升 patch。