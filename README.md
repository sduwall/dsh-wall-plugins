# dsh-wall-plugins

统一管理 wall 侧自研或 fork 的 dsh 插件。每个插件都是独立 npm 包，保留自己的 `package.json`、锁文件和构建脚本；根目录暂不引入 pnpm/npm workspace，避免不同插件的依赖解析互相干扰。

| 插件 | 说明 | 状态 |
| --- | --- | --- |
| [dsh-langfuse](./dsh-langfuse) | Langfuse LLM 可观测插件，带 Profile / 工作台 / clientId 多租户上下文 | 已适配 dsh `0.2.2-rc.5` |
| [dsh-client-info](./dsh-client-info) | 客户端信息上报插件：按 LOGIN / HEARTBEAT / CLOSE 上报到 dsh-manager，带设置面板与事件通知 | 已适配 cordis `4.0.5`–`4.2.0-alpha.2`、dsh-settings `0.2.1-rc.5`–`0.2.3-alpha.3` |

`dsh-client-info` 原在 `dsh-plugins` monorepo 内维护，现整体迁入本仓；原仓的提交历史里仍可查到它早前的演进记录。`dsh-wall-notifier`、`dsh-wall-mcp-manager` 仍在各自独立仓库，`dsh-wall-mdb-manager` 仍留在 `dsh-plugins` monorepo，后续需要统一时再用 `git subtree` 等方式迁入以保留提交历史。

## 本地验证

```bash
cd dsh-langfuse
npm ci
npm run check
```

```bash
cd dsh-client-info
npm install
npm test
```

`dsh-client-info` 迁入时未带走原仓的 `node_modules`（原仓是 hoisted 软链），首次使用需在插件目录内自行安装依赖。

## 新增插件

在仓库根目录新建子目录，插件自行维护 `package.json` 与锁文件；根目录 `.gitignore` 已统一忽略 `node_modules/`、`dist/` 等生成物。

## 远端

```bash
git remote add origin https://gitee.com/sduwall/dsh-wall-plugins.git
git push -u origin main
```
