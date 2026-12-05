# dsh-wall-plugins

wall 侧自研或 fork 的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）插件集合。
每个插件都是独立 npm 包，保留自己的 `package.json`、锁文件和构建脚本；根目录不引入 pnpm/npm workspace，
避免不同插件的依赖解析互相干扰——因此每个插件都能单独安装、单独发版、单独打 tag。

[MIT](./LICENSE) · Node.js ≥ 22 · 适配 DSH `0.2.x`

## 插件

| 插件 | npm 包 | 说明 | 适配 |
| --- | --- | --- | --- |
| [dsh-langfuse](./dsh-langfuse) | `@sduwall/dsh-langfuse` | Langfuse LLM 可观测：每会话一棵 OTel trace 树，带 Profile / 工作台 / clientId 多租户上下文、反馈打分、子 agent 血缘 | dsh `0.2.2-rc.5` |
| [dsh-client-info](./dsh-client-info) | `dsh-client-info` | 客户端信息上报：按 LOGIN / HEARTBEAT / CLOSE 上报到 dsh-manager，带设置面板与事件通知 | cordis `4.0.5`–`4.2.0-alpha.2`、dsh-settings `0.2.1-rc.5`–`0.2.3-alpha.3` |
| [dsh-wall-notifier](./dsh-wall-notifier) | `@sduwall/dsh-wall-notifier` | 内网邮件 / 消息发送：既是供其他插件调用的 Cordis 服务，也注册为模型工具；带设置面板与通道自检 | dsh `>=0.1.2-alpha`、dsh-settings `>=0.1.2-alpha.2` |

`dsh-client-info` 原在 `dsh-plugins` monorepo 内维护、`dsh-wall-notifier` 原在独立仓库
`gitee.com/sduwall/dsh-wall-notifier` 维护，两者现均以 `git subtree` 整体迁入本仓（保留原提交历史）。
`dsh-wall-mcp-manager` 仍在独立仓库，`dsh-wall-mdb-manager` 留在 `dsh-plugins` monorepo，
后续需要统一时同样用 `git subtree` 迁入。

## 安装

插件装进宿主 profile，由 `dsh plugin` 接管依赖并自动把声明了 `dsh.bundle` 的包追加进 profile 的 bundles 层列表，
重启宿主生效：

```bash
dsh plugin --profile <profile> add @sduwall/dsh-langfuse
dsh plugin --profile <profile> add dsh-client-info
dsh plugin --profile <profile> add @sduwall/dsh-wall-notifier
```

也可以先在本地 clone 后按路径安装：`dsh plugin --profile <profile> add ./dsh-client-info`。
各插件的配置项、兼容范围、真机验证结果见对应目录下的 README。

## 目录约定

- 一个插件一个子目录，`package.json` 的 `name` 即发布包名，`files` 只放运行时需要的东西。
- 锁文件跟插件走（`dsh-langfuse` 用 npm，`dsh-client-info` 用 pnpm），根目录不做统一安装。
- `dsh.compatibility` 记录真机验证过的宿主版本，升级宿主后请同步复验。
- `dist/`、`node_modules/`、`*.tgz`、`.env` 一律不入库（见 `.gitignore`）。

## 本地验证

```bash
node scripts/check-all.mjs                 # 逐个插件跑各自的 check / test
node scripts/check-all.mjs dsh-client-info # 只跑一个
```

单独跑：

```bash
cd dsh-langfuse  && npm ci    && npm run check
cd dsh-client-info && npm install && npm test
cd dsh-wall-notifier && npm install && npm run check
```

`dsh-client-info` 迁入时没有带走原仓的 `node_modules`（原仓是 hoisted 软链），首次使用需在插件目录内自行安装依赖。

## 新增插件

在仓库根目录新建子目录，插件自行维护 `package.json` 与锁文件。最低要求（完整包元信息、`LICENSE`、
`CHANGELOG.md`、`dsh.compatibility`、可跑通的 `test`）见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 贡献与安全

- 提交前读 [CONTRIBUTING.md](./CONTRIBUTING.md)：目录约定、提交格式、fork 规则、发版流程。
- 安全问题按 [SECURITY.md](./SECURITY.md) 私下反馈，不要在 Issue 里贴 token、Webhook、MAC 地址。

## 许可证

[MIT](./LICENSE)。`dsh-langfuse` fork 自 `TtTRz/dsh-langfuse`（MIT），其目录下的 `LICENSE` 保留上游署名；
其余插件版权归 sduwall。各插件目录下的 `LICENSE` 为最终依据。

## 远端与发布

```bash
git remote add origin https://gitee.com/sduwall/dsh-wall-plugins.git
git push -u origin main
```

发布按插件单独进行：`cd dsh-<名字> && npm version <major|minor|patch> && npm publish`，
并打 `dsh-<名字>@<version>` 形式的 tag 便于追溯。