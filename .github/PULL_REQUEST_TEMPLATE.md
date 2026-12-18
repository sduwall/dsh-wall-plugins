<!-- 标题建议遵循 Conventional Commits，如 feat(langfuse): add xxx -->

## 变更说明

<!-- 做了什么、为什么；涉及 Cordis 服务契约或配置 Schema 变化时请明确指出 -->

## 影响插件

- [ ] `dsh-client-info`
- [ ] `dsh-langfuse`
- [ ] `dsh-wall-notifier`
- [ ] `dsh-wall-settings-bridge`
- [ ] 仓库工程化 / 文档 / 发布流程

## 测试

- [ ] 对应插件 `pnpm install` 成功
- [ ] `pnpm run test` 通过（或 `node --test` / `node --check`）
- [ ] `pnpm run typecheck` / `pnpm run lint` 通过（配置了的插件）
- [ ] 在真实 DeepSeek Harness 宿主中验证安装、配置与运行
- [ ] 手动验证步骤：

## 兼容性

- [ ] 适配 DSH `0.2.2-rc.5` 及以上基线
- [ ] 未破坏插件间 Cordis 服务（如 `dshWallNotifier`、settings bridge）契约
- [ ] 配置项变更有默认值与迁移说明

## 文档与版本

- [ ] 更新对应插件 `CHANGELOG.md`
- [ ] 必要时更新 README / README.zh / `DEPENDENCIES.md`
- [ ] 版本号与发布方式已确认（npm 包名与 scope）
