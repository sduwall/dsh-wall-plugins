/**
 * 配置桥（薄适配层）。
 *
 * <p>回环校验、JSON 收发、密钥脱敏、describe/mutate 路由、SSE 在线连接都来自
 * `@sduwall/dsh-wall-settings-bridge`——那套逻辑与 `dsh-wall-notifier` 等插件
 * 共用，改一处两边同时生效。本文件只保留本插件的三件专属事：
 *
 * 1. 路由前缀与命名空间（`/api/dsh-client-info` / `dsh-client-info`）；
 * 2. 描述符定位的运行时键（0.1.7+ 用 profile 条目 id 寻址）；
 * 3. 把「连接测试 / 通知测试 / 窗口在线」三个钩子按本插件的语义接上。
 *
 * <p>为什么需要自建路由：DSH 官方 `/api` 的 settings 读写受
 * `dsh-host-apiproxy` 的 `WEB_SETTINGS_NAMESPACES` 硬编码白名单限制，
 * 第三方命名空间一律返回 `settings-not-exposed`。插件只能像社区插件那样，
 * 用自己的 loopback 路由重新暴露自己的命名空间。
 *
 * @module
 */
import { redactSecrets } from '@deepseek-ai/dsh-settings'
import {
  isLoopbackRequest,
  locateDescriptor as locate,
  registerConfigBridge,
  toWireView,
} from '@sduwall/dsh-wall-settings-bridge'

/** 配置桥路由前缀（同源、默认仅回环） */
export const BRIDGE_PREFIX = '/api/dsh-client-info'

/** 允许通过本桥读写的命名空间——只有自己，绝不代理别人的配置 */
export const BRIDGE_NAMESPACE = 'dsh-client-info'

/**
 * 定位本插件的配置描述符（包了一层固定命名空间，调用方不必每次传）。
 *
 * @param {{ describe: (options?: object) => Array<object> }} settings settings 服务
 * @param {() => string} [settingsKey] 运行时寻址键
 * @returns {object|undefined}
 */
export function locateDescriptor(settings, settingsKey) {
  return locate(settings, { namespace: BRIDGE_NAMESPACE, settingsKey })
}

/**
 * 注册配置桥路由。
 *
 * <p>标准端点与可选端点见共享包的 `registerConfigBridge`；本插件额外用到的是
 * `probe`（试连服务端）、`notifyTest`（发一条测试通知）和 `presence`
 * （SSE 感知 DSH 页面窗口存活）。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文（需 webServer 与 settings）
 * @param {{
 *   probe?: () => Promise<object>,
 *   notifyTest?: () => Promise<object>,
 *   presence?: { attach: (id: number) => void, detach: (id: number) => void },
 *   describeExtras?: () => object | Promise<object>,
 *   settingsKey?: () => string,
 * }} [hooks]
 * @returns {() => void} 反注册函数
 */
export function registerBridgeRoutes(ctx, hooks = {}) {
  return registerConfigBridge(ctx, {
    prefix: BRIDGE_PREFIX,
    namespace: BRIDGE_NAMESPACE,
    settingsKey: hooks.settingsKey,
    probe: hooks.probe,
    notifyTest: hooks.notifyTest,
    // 「与客户端上报冲突」这类运行时状态，随 describe 一起回给设置页
    describeExtras: hooks.describeExtras,
    presence:
      hooks.presence === undefined
        ? undefined
        : { attach: hooks.presence.attach, detach: hooks.presence.detach },
  })
}

export { isLoopbackRequest, toWireView, redactSecrets }
