/**
 * DSH 插件：内网邮件 / 消息发送能力。
 *
 * 同时以两种形态暴露同一份能力：
 *
 * 1. **Cordis 服务** `ctx.dshWallNotifier` —— 供其他插件调用
 *    （`export const inject = ['dshWallNotifier']` 后使用 `ctx.dshWallNotifier.sendMail(...)`）；
 * 2. **工具** `notify_email` / `notify_message` —— 供大模型调用。
 *
 * 为什么必须两种都做：MCP server（哪怕是现成的开源实现）只能满足第 2 条，
 * 它的工具经 mcp-client 注册进 `ctx.tools`，其他 DSH 插件拿不到——插件之间
 * 唯一的通信方式是 Cordis 服务。两条路径共用同一套适配层与白名单校验，
 * 不存在「工具绕过策略」的可能。
 *
 * @module
 */

import Schema from '@deepseek-ai/schemastery'
import { createAdapters } from './adapter.js'
import { verifyContent, verifyDelivered } from './signature.js'
import { defineNotifierTools } from './tools.js'
import { registerUi } from './ui-server.js'

export const name = 'dsh-wall-notifier'

/** 工具层依赖 `tools`；`settings` 可选（DSH ≥ 0.1.2-alpha 才提供），缺失时按组合层配置工作 */
export const inject = ['tools']

const SETTINGS_NAMESPACE = 'dsh-wall-notifier'

/** 本插件注册的工具名，用于审批钩子识别自己的调用 */
const TOOL_NAMES = new Set(['notify_email', 'notify_message'])

/**
 * 凭据字段一律 `.role('secret').default(undefined)`：
 * settings 的 `redactSecrets` 按 `value !== undefined` 判定 `set`，而 schemastery
 * 会给每个 string 补默认值，不压回 undefined 就会把「没配凭据」显示成「已配置」。
 */
const Secret = () => Schema.string().role('secret').default(undefined)

const Http = Schema.object({
  url: Schema.string().default(''),
  method: Schema.string().default('POST'),
  token: Secret(),
  timeoutMs: Schema.number().default(15000).min(1000),
})

/**
 * 出站内容签名配置。
 *
 * **默认关闭**：签名只有在「对端持有同一把密钥且有校验程序」时才有意义，
 * 否则只是一段没人看的噪声。开启前先确认接收侧准备好了。
 *
 * 这是**签名不是加密**：内容仍然明文，它证明来源与完整性，不提供机密性。
 */
const Signature = Schema.object({
  enabled: Schema.boolean().default(false),
  /** HMAC 密钥；接收侧校验时用同一把 */
  secret: Secret(),
  /** 密钥标识，写进签名里。轮换期间可并存新旧两把，校验方按 kid 选 */
  keyId: Schema.string().default('default'),
  /** 落位：both（头+正文）/ header（只头）/ body（只正文） */
  placement: Schema.union(['both', 'header', 'body']).default('both'),
  /** 校验时允许的时效窗口（秒）。0 = 不校验时间；设了可防重放 */
  maxAgeSec: Schema.number().default(0),
}).default({})

const Config = Schema.object({
  enabled: Schema.boolean().default(true),
  mail: Schema.object({
    mode: Schema.union(['http', 'smtp']).default('http'),
    http: Http,
    smtp: Schema.object({
      /**
       * 服务商预设：只提供连接参数默认值，显式配置一律覆盖。
       * 网易系 / QQ / Gmail 三家的 host、port、secure 各不相同，用预设省去抄参数。
       */
      preset: Schema.union(['netease-163', 'qq', 'gmail', 'custom']).default('custom'),
      host: Schema.string().default(''),
      // port 与 secure 留空时才回落到预设值；填了就以填写的为准
      port: Schema.number().default(undefined),
      secure: Schema.boolean().default(undefined),
      user: Schema.string().default(''),
      /** 网易 / QQ / Gmail 都要填「授权码」或「应用专用密码」，不是邮箱登录密码 */
      pass: Secret(),
      from: Schema.string().default(''),
    }),
    /** 默认收件人：调用方未显式传 `to` 时回落到此处（界面里可配） */
    defaultRecipients: Schema.array(String).default([]),
  }).default({}),
  im: Schema.object({
    mode: Schema.union(['http', 'webhook']).default('http'),
    http: Http,
    webhook: Schema.object({
      platform: Schema.union(['wecom', 'dingtalk', 'feishu']).default('wecom'),
      url: Schema.string().default(''),
      secret: Secret(),
    }),
    /** 默认收件人：调用方未显式传 `to` 时回落到此处（界面里可配） */
    defaultRecipients: Schema.array(String).default([]),
  }).default({}),
  signature: Signature,
  policy: Schema.object({
    /** 模型调用前是否必须人工确认。默认开启：发送不可撤销 */
    requireApproval: Schema.boolean().default(true),
    /** 是否放行白名单之外的收件人 */
    allowExternal: Schema.boolean().default(false),
    allowedDomains: Schema.array(String).default([]),
    allowedTargets: Schema.array(String).default([]),
  }).default({}),
})

export { Config }

/**
 * 凭据回退到环境变量。
 *
 * 密钥类字段（SMTP 授权码、飞书加签密钥、内容签名密钥、发件账号）在 YAML 里
 * 留空或不填时，自动从同名环境变量读取：
 *   mail.smtp.user    ← NOTIFIER_MAIL_USER
 *   mail.smtp.pass    ← NOTIFIER_MAIL_PASS   （网易 16 位授权码，不是登录密码）
 *   im.webhook.secret ← NOTIFIER_FEISHU_SECRET（飞书加签密钥）
 *   signature.secret  ← NOTIFIER_SIGN_SECRET （出站内容签名 HMAC 密钥）
 *
 * 这样 YAML 配置可安全提交 / 同步（敏感字段永远留空），密钥只在运行时从进程
 * 环境注入（系统钥匙串、chmod 600 的 .env、或 DSH 自身 secret 机制），不落盘。
 * YAML 里写了非空值则优先于环境变量。
 *
 * @param {object} config 来自 Schema 的插件配置
 * @returns {object} 合并环境变量后的配置
 */
export function withSecretEnv(config) {
  const base = config ?? {}
  const {
    NOTIFIER_MAIL_USER,
    NOTIFIER_MAIL_PASS,
    NOTIFIER_FEISHU_SECRET,
    NOTIFIER_SIGN_SECRET,
  } = process.env
  const mail = base.mail ?? {}
  const smtp = mail.smtp ?? {}
  const im = base.im ?? {}
  const webhook = im.webhook ?? {}
  const signature = base.signature ?? {}
  return {
    ...base,
    mail: {
      ...mail,
      smtp: {
        ...smtp,
        user: smtp.user || NOTIFIER_MAIL_USER,
        pass: smtp.pass || NOTIFIER_MAIL_PASS,
      },
    },
    im: {
      ...im,
      webhook: {
        ...webhook,
        secret: webhook.secret || NOTIFIER_FEISHU_SECRET,
      },
    },
    signature: {
      ...signature,
      secret: signature.secret || NOTIFIER_SIGN_SECRET,
    },
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config
 */
export async function apply(ctx, config) {
  /** 当前生效配置读取器；每次读取都合入环境变量回退，so 运行时改 env 不需重启即可生效 */
  let source = () => withSecretEnv(config)
  /** 当前适配器对；配置变化时整体重建 */
  let adapters = undefined
  /** 重建串行化，避免连续保存导致新旧适配器交叉 */
  let queue = Promise.resolve()
  let closed = false

  /**
   * 重建适配器。
   *
   * 换接口地址或凭据后必须重建：SMTP 的 transporter 持有长连接，
   * 沿用旧的会继续打到老地址。旧适配器有 dispose 的先释放。
   */
  async function rebuild() {
    const previous = adapters
    const next = source().enabled === false ? undefined : await createAdapters(source())
    adapters = next
    if (previous?.mail?.dispose) await previous.mail.dispose().catch(() => {})
    if (previous?.im?.dispose) await previous.im.dispose().catch(() => {})
  }

  function current() {
    if (adapters === undefined) throw new Error('发送能力未启用（enabled=false）')
    return adapters
  }

  /**
   * 对外服务 API。
   *
   * 方法里间接取 `adapters` 而不是闭包捕获实例，这样配置热更新后
   * 已注入 `dshWallNotifier` 的插件无需改动即可用上新适配器。
   */
  const api = {
    /**
     * 发邮件。
     * @param {{ to: string[], subject?: string, body: string, format?: string }} req
     * @param {{ via?: 'http'|'smtp', signal?: AbortSignal }} [options]
     *   `via` 省略时用 `mail.mode` 指定的默认通道；两类通道可以同时配着，
     *   这里临时换道不需要改配置、不需要重启。
     */
    // 一律 `async`：未启用时 `current()` 是**同步**抛出的，不包一层 async
    // 的话 `ctx.dshWallNotifier.sendMail(...).catch(...)` 会在 .catch 之前就炸掉。
    // Cordis 服务的调用方默认这些方法返回 promise。
    sendMail: async (req, options) => {
      const to = toOrDefault(req.to, source().mail.defaultRecipients)
      return current().mail.send({ ...req, to }, options)
    },
    /** 发消息，`via` 可选 `http` / `webhook`，语义同上 */
    sendMessage: async (req, options) => {
      const to = toOrDefault(req.to, source().im.defaultRecipients)
      return current().im.send({ ...req, to }, options)
    },
    /** 供调用方在发送前自查，避免发出去才被拒 */
    get policy() {
      return source().policy ?? {}
    },
    /** 当前可用通道与默认通道，供诊断与界面展示 */
    get channels() {
      const adapter = current()
      return {
        mail: { default: adapter.mail.default, available: adapter.mail.channels },
        im: { default: adapter.im.default, available: adapter.im.channels },
      }
    },
    /**
     * 自检，**不发任何消息**。
     *
     * SMTP 通道会真的连一次服务器并验证凭据（能抓出授权码填错、服务没开这类问题）；
     * HTTP / webhook 通道只检查配置完整性——对它们来说试探性请求就是真的发消息了。
     *
     * @param {{ via?: string }} [options] 指定通道，省略时用默认通道
     */
    verifyMail: async (options) => current().mail.verify(options),
    verifyMessage: async (options) => current().im.verify(options),
    /**
     * 校验一段「已送达内容」的签名——**接收侧用**。
     *
     * 内网服务、运维脚本或另一个插件拿到收到的正文、主题、收件人后直接调它。
     * 正文里的签名块会自动剥离（签名覆盖的是不含签名块的原文），
     * 若 `content.signature` 里已经带了解析好的签名对象则优先用它。
     *
     * 刻意**不经过 `current()`**：校验一段内容与「本插件是否启用发送」无关，
     * 一个只收不发的部署也要能验。
     *
     * @param {{ to: string[], subject?: string, body: string, signature?: object }} content
     * @param {object} [overrides] 覆盖签名配置（如换 kid 对应的密钥）
     * @returns {Promise<{ ok: boolean, reason: string }>}
     */
    verifySignature: async (content, overrides) => {
      const options = { ...source().signature, ...overrides }
      return content?.signature !== undefined
        ? verifyContent(content, content.signature, options)
        : verifyDelivered(content, options)
    },
  }

  // 服务层：其他插件 inject: ['dshWallNotifier'] 后即可调用
  ctx.effect(() => ctx.provide('dshWallNotifier', api))

  // 工具层：注册给大模型。定义只读 api，配置变化无需重注册
  for (const tool of defineNotifierTools({
    sendMail: api.sendMail,
    sendMessage: api.sendMessage,
    policy: () => source().policy ?? {},
    // 群机器人 webhook 的目标由配置固定，此时 `to` 可省略也不做白名单校验；
    // 换成 http 通道后自动恢复。每次调用现取，配置热更新后跟着变。
    messageTargetChecked: async () => current().im.usesRecipients(),
  })) {
    ctx.effect(() => ctx.tools.register(tool))
  }

  // Web 配置界面（可选）：webServer 就绪后再挂桥路由；headless / CLI 不挂也不影响发送能力。
  // 注意用 ctx.inject 等 webServer 真正可用，而非 ctx.get 在 apply 时取——后者在插件
  // 激活早于 webServer 时拿到 undefined，导致路由永不注册（GUI 在但 /api 404）。
  ctx.inject(['webServer'], (wctx) => {
    wctx.effect(() =>
      registerUi(wctx.webServer, {
        namespace: SETTINGS_NAMESPACE,
        // 惰性取：settings 不在本插件 inject 列表里，直接读 ctx.settings 会被 cordis
        // 拒绝（cannot get property "settings" without inject）；而 ctx.get 是 strict 的，
        // 只在提供方 fiber 已激活时才返回值——注册时取一次会永久拿到 undefined
        // （settings 常晚于 webServer 激活），所以传函数进去按请求现取。
        getSettings: () => ctx.get('settings'),
        api,
        schema: Config,
      }),
    )
  })

  /**
   * 审批闸门：模型调用发送类工具时必须经人确认。
   *
   * 只拦自己注册的工具，其余调用原样放行（return next()）。
   * 服务层调用不走这里——那是插件主动调用，调用方自己负责。
   */
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!TOOL_NAMES.has(exec?.name)) return next()
    if (source().policy?.requireApproval === false) return next()
    return { kind: 'ask', reason: '发送邮件/消息不可撤销，需要确认' }
  })

  function onChange() {
    queue = queue
      .then(async () => {
        if (closed) return
        await rebuild()
      })
      .catch((error) => {
        ctx.logger.warn(`[dsh-wall-notifier] 应用配置失败：${errorText(error)}`)
      })
    // 返回 queue，调用方（如 apply 里的首建）可 await，确保回调已串行进入队列
    return queue
  }

  // 接入 settings：等 settings 服务就绪（DSH ≥ 0.1.2-alpha 提供）后再注册面板，
  // 缺失时（headless / CLI）这段不执行，下面的 onChange() 兜底建一次适配器。
  ctx.inject(['settings'], (sctx) => {
    sctx.settings.installSection(sctx, SETTINGS_NAMESPACE, Config, config, {
      setSource: (value) => {
        source = value
      },
      onChange,
    })
  })

  // 没有 settings 服务时上面不会触发，这里兜底建一次。
  // 用 await 等首建完成：保证 apply 返回时 ctx.dshWallNotifier 已可用，
  // 消除「加载完成 → 首次异步重建」之间的 adapters === undefined 空窗
  // （该空窗会让同步读取 channels/policy 直接抛「发送能力未启用」）。
  await onChange()

  return async () => {
    closed = true
    await queue.catch(() => {})
    if (adapters?.mail?.dispose) await adapters.mail.dispose().catch(() => {})
    if (adapters?.im?.dispose) await adapters.im.dispose().catch(() => {})
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 收件人回落：调用方没传 `to` 时，用配置里的默认收件人。
 * `to` 为 undefined / 空数组 / 空字符串都算「没传」，避免发空信。
 */
function toOrDefault(to, fallback) {
  if (Array.isArray(to) && to.length > 0) return to
  if (typeof to === 'string' && to.trim() !== '') return [to]
  return Array.isArray(fallback) && fallback.length > 0 ? fallback : []
}
