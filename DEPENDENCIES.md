# 依赖与许可证说明（dsh-wall-plugins）

本仓库包含四个 DeepSeek Harness（dsh）插件：

| 插件 | 包名 | 版本 | 说明 |
| --- | --- | --- | --- |
| 客户端信息采集 | `@sduwall/dsh-client-info` | 0.1.3 | 采集并上报客户端环境/版本信息 |
| Langfuse 追踪 | `@sduwall/dsh-langfuse` | 0.3.1 | 把 dsh 会话/LLM 调用链路导出到 Langfuse（OpenTelemetry） |
| 通知渠道 | `@sduwall/dsh-wall-notifier` | 0.2.2 | 邮件与飞书/钉钉/企业微信等消息通知 |
| 设置桥接 | `@sduwall/dsh-wall-settings-bridge` | 0.1.2 | 插件设置读写的共享桥接层（纯 Node 内置模块，无第三方运行时依赖） |

各插件自身代码均基于 [MIT](LICENSE) 许可证发布。

## 1. 运行时依赖（dependencies）

| 依赖 | 使用插件 | 版本 | 用途 | 许可证 |
| --- | --- | --- | --- | --- |
| @deepseek-ai/schemastery | client-info、langfuse、notifier | ^3.18.1 / ^3.19.0 | 插件配置 Schema 定义与校验 | 以官方包内 LICENSE 为准 |
| @sduwall/dsh-wall-settings-bridge | client-info、notifier | `workspace:^`（仓内本地链接；发布时改写为 `^0.1.2` 这类 semver） | 共享设置读写桥接（本仓库内部包，MIT） | MIT |
| @opentelemetry/api | langfuse | ^1.9.1 | OpenTelemetry API | Apache-2.0 |
| @opentelemetry/core | langfuse | ^2.10.0 | OTel 核心 | Apache-2.0 |
| @opentelemetry/resources | langfuse | ^2.10.0 | 资源属性 | Apache-2.0 |
| @opentelemetry/sdk-trace-base | langfuse | ^2.10.0 | 追踪 SDK | Apache-2.0 |
| @opentelemetry/otlp-transformer | langfuse | ^0.221.0 | OTLP 导出数据转换 | Apache-2.0 |

`dsh-wall-settings-bridge` 不依赖任何第三方 npm 包，仅使用 Node.js 内置模块（`node:fs`、`node:path` 等）。

## 2. 开发 / 构建依赖（devDependencies）

| 依赖 | 使用插件 | 版本 | 用途 | 许可证 |
| --- | --- | --- | --- | --- |
| @deepseek-ai/cordis | client-info、langfuse、notifier | ^4.1.0 | 插件框架（Cordis） | 以官方包内 LICENSE 为准（Cordis 生态通常为 MIT） |
| @deepseek-ai/cordis-plugin-timer | client-info | ^1.2.0 | 定时任务插件 | 以官方包内 LICENSE 为准 |
| @deepseek-ai/cordis-plugin-loader | notifier | ^1.1.0 | 插件加载器 | 以官方包内 LICENSE 为准 |
| @deepseek-ai/dsh-home-paths | client-info | 0.2.2-rc.5 | dsh 主目录路径 | 以官方包内 LICENSE 为准 |
| @deepseek-ai/dsh-host-webserver | client-info、notifier | 0.2.2-rc.5 | dsh 宿主 Web 服务接口 | 以官方包内 LICENSE 为准 |
| @deepseek-ai/dsh-settings | client-info、notifier | 0.2.2-rc.5 | dsh 设置服务接口 | 以官方包内 LICENSE 为准 |
| @deepseek-ai/dsh-tools | notifier | 0.2.2-rc.5 | dsh 工具注册接口 | 以官方包内 LICENSE 为准 |
| @deepseek-ai/dsh-command-feedback | langfuse | 0.2.2-rc.5 | 命令反馈接口 | 以官方包内 LICENSE 为准 |
| @deepseek-ai/dsh-error | langfuse | 0.2.2-rc.5 | 错误类型 | 以官方包内 LICENSE 为准 |
| @deepseek-ai/dsh-invariants | langfuse | ^0.2.0-rc.2 | 不变量断言 | 以官方包内 LICENSE 为准 |
| @deepseek-ai/dsh-llm | langfuse | 0.2.2-rc.5 | LLM 调用抽象 | 以官方包内 LICENSE 为准 |
| @deepseek-ai/dsh-scope | langfuse | 0.0.1-rc.1 | 作用域/上下文 | 以官方包内 LICENSE 为准 |
| @deepseek-ai/dsh-session | langfuse | 0.2.2-rc.5 | 会话模型 | 以官方包内 LICENSE 为准 |
| @deepseek-ai/dsh-session-telemetry | langfuse | 0.2.2-rc.5 | 会话遥测 | 以官方包内 LICENSE 为准 |
| typescript | langfuse | ^5.9.2 | 类型检查/编译 | Apache-2.0 |
| tsup | langfuse | ^8.5.0 | 打包（esbuild） | MIT |
| vitest | langfuse | ^3.2.4 | 单元测试 | MIT |
| @biomejs/biome | langfuse | ^2.5.8 | 格式化/Lint | MIT |
| @types/node | langfuse | ^24.3.0 | Node.js 类型 | MIT |

> 其余三个插件（client-info、notifier、settings-bridge）为纯 JavaScript（ESM/CJS），通过 `node --check` 与内置测试运行器校验，无构建步骤；具体脚本见各包 `package.json`。

## 3. 运行时与外部服务

- **DeepSeek Harness（dsh）宿主**：插件运行所依赖的宿主程序与 `@deepseek-ai/dsh-*`、`@deepseek-ai/cordis` 等 SDK 由 DeepSeek 提供，其许可证、使用条款与分发边界以官方仓库/包内声明为准。本仓库的 MIT 许可**仅覆盖本仓库自有插件代码**，不覆盖 dsh 宿主及其 SDK。
- **Langfuse（可选）**：`dsh-langfuse` 把数据发往用户自建的 Langfuse 实例；Langfuse 核心为 MIT Expat，EE 功能为商业许可，见 <https://github.com/langfuse/langfuse>。
- **邮件/IM 渠道（notifier）**：SMTP 服务器、飞书/钉钉/企业微信机器人等由用户自行配置，相关服务条款与数据处理由用户与对应服务商约定。

## 4. 生成完整许可证清单

```bash
# 在仓库根目录执行（pnpm workspace 一次装齐全部包）
pnpm install
pnpm licenses list --prod
```

发布到 npm 前，建议为每个包生成 `LICENSE` 与第三方声明（`pnpm licenses list --json` 或 `license-checker`），并确认 `@deepseek-ai/*` 依赖的许可证允许作为插件依赖分发。

## 5. 合规建议

1. 四个包名已统一到 `@sduwall/` 作用域；发布前在 registry 核对同名包未被占用。
2. `@deepseek-ai/dsh-*` 目前为上游预发布版本（`0.2.2-rc.5`）；待上游发布正式版后，再把依赖范围锁定到非 rc 版本并跑真机验证。
3. 插件 README 中应明确"需要用户自行安装 DeepSeek Harness"，避免使用者误以为本仓库包含 dsh 宿主。
