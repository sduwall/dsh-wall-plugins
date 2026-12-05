# 贡献指南

本仓是 wall 侧 DSH 插件的集合：一个子目录一个 npm 包，各自独立安装、独立发版。

## 环境

- Node.js 22（`.nvmrc`），`dsh-langfuse` 要求宿主 ≥ 22.19
- 每个插件按自己的锁文件装依赖：`dsh-langfuse` 用 npm，`dsh-client-info` 用 pnpm
- 建议装一份上游 `dsh` 宿主，用于真机验证插件加载

## 新增插件

1. 在仓库根目录新建 `dsh-<名字>/`，初始化 `package.json` 与锁文件。
2. `package.json` 至少包含：
   - `name` / `version` / `description` / `license`
   - `author` / `homepage` / `bugs`
   - `repository`：`url` 指向本仓、`directory` 指向子目录
   - `keywords`、`engines`、`files`（只放运行时产物）
   - `publishConfig.access = "public"`
   - `dsh.bundle.patch`（或 `dsh.client`）与 `dsh.compatibility`（记录真机验证过的宿主版本）
   - `test` 脚本（CI 与本地验证都会调用）
3. 补齐 `README.md`、`CHANGELOG.md`（[Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式）、`LICENSE`。
4. 在本仓 `README.md` 的插件表里加一行。

## 代码与文档

- 文本统一 LF，UTF-8；缩进 2 空格（见 `.editorconfig`）。
- 插件不要互相 `import`，跨插件能力走 Cordis service（`ctx.get(...)` 惰性获取，不写进 `inject` 以免变成硬依赖）。
- 设置页、路由、桥接口的说明写进插件 README，不要只留在提交信息里。

## 提交

提交信息用 Conventional Commits：`feat:` / `fix:` / `docs:` / `refactor:` / `chore:` / `test:`，
一次提交只做一件事；涉及版本与兼容性的改动同步写进对应插件的 `CHANGELOG.md`。

提交前请至少跑通：

```bash
node scripts/check-all.mjs <插件目录名>
```

## fork 第三方插件

- 保留上游 `LICENSE` 与版权署名，可在其后追加自己的修改年份。
- README 顶部写明 fork 自哪个仓库/版本、改了什么、适配到哪个宿主版本。
- 包名使用 `@sduwall/` 作用域，避免与上游抢名字。

## 发版

```bash
cd dsh-<名字>
npm version <major|minor|patch>   # 同步更新 CHANGELOG
npm publish
git tag dsh-<名字>@<version> && git push --tags
```

发版前用真实宿主验证一遍加载与配置读写；`dsh.compatibility` 里记录的版本应当是验证过的那几个。

**兼容基线**：四个包的 `dsh.compatibility.baselineDsh` 统一为 `0.2.2-rc.5`，`dsh` 范围为
`>=0.2.2-rc.5 <0.3.0`。要让某个更高的宿主版本进入支持范围，先用仓根的真机验证器
`node scripts/verify-dsh-env.mjs`（真实 npm 安装 + import + 契约探测，缓存 `dsh-check-env/`，
可用 `DSH_CHECK_ENV_DIR` 复用别的仓已有缓存）跑绿，再把版本补进 `verifiedDshVersions`；
验证器报 `UNAVAILABLE` 的版本是上游发布不完整，不能当已验证。