import { createRequire } from 'node:module'
import Schema from '@deepseek-ai/schemastery'
// 用命名空间导入：0.2.x 删除了 installSettingsSection 导出，静态具名导入会在
// 模块链接期直接报错；命名空间导入则只在真正调用时才取该符号。
import * as dshSettings from '@deepseek-ai/dsh-settings'
import { BRIDGE_PREFIX, registerBridgeRoutes } from './settings-bridge.js'
import {
  ReportClient,
  detectNetworkIdentity,
  resolveClientId,
  onlineDurationSeconds,
} from './report-client.js'
import { EventNotifier } from './notifier.js'
import { PresenceTracker } from './presence.js'
import { checkDeskConflict } from './desk-coexist.js'
import { OidcSession, DEFAULT_ISSUER, DEFAULT_CLIENT_ID } from './oidc-client.js'
import { isLoopbackRequest, sendJson } from '@sduwall/dsh-wall-settings-bridge'

const require = createRequire(import.meta.url)

/** 读取插件自身版本号，作为 clientVersion 的兜底默认值 */
function defaultVersion() {
  try {
    return require('../package.json').version ?? ''
  } catch {
    return ''
  }
}

export const name = 'dsh-client-info'

/**
 * 硬依赖 `timer` 服务：`ctx.interval` 是 cordis-plugin-timer 通过
 * `ctx.mixin` 挂到 ctx 上的，未声明 inject 直接读取会被 Guard 拒绝
 * （`cannot get property "timer" without inject`）。
 * dsh-base 组合包已插入 timer 行，故该依赖在 DSH 中总能满足。
 *
 * 注意：`settings` 不在此列——它是**可选**依赖，由下方 `ctx.inject(['settings'], ...)`
 * 按需接入，没有挂载 settings 服务的宿主里插件依然按组合配置正常工作。
 */
export const inject = ['timer']

/** 用户可配置的 settings 命名空间（对应 settings.yaml 中的 `dsh-client-info:` 段）。
 * 0.1.2-alpha 起 dsh-settings 移除了顶层 settingsNamespace，命名空间改为字面量
 * 小写连字符字符串；0.1.7+ / 0.2.x 则按 profile 条目 id 寻址（见 resolveEntryId）。 */
const SETTINGS_NAMESPACE = 'dsh-client-info'

/** 条目 id 无法解析时的兜底后缀匹配 */
const ENTRY_ID_SUFFIX = 'dsh-client-info'

/**
 * 把「可热改」字段标成 volatile。
 *
 * DSH 0.1.7-alpha.1 起 settings 自动表单只投影 volatile 字段，且只有 volatile
 * 变更才能在不重启插件 fiber 的前提下原地写回 Config 引用——这正是本插件想要的
 * 语义：改配置只触发一次 onChange 重建/热更新会话，不该把插件整体卸载重挂。
 * schemastery 3.18.4 起提供 `.volatile()`；更早版本直接补 `meta.volatile`。
 */
// 0.1.x 的 SettingsProvider.describe() 用 structuredClone 复制配置，volatile
// 包装里的 `get` 函数不可克隆，会直接抛 DataCloneError。因此在 0.1.x 世代下
// 保持普通字段（它本就不用 volatile，靠 installSection 注册命名空间即可）。
const USE_VOLATILE = typeof dshSettings.installSettingsSection !== 'function'

function volatileField(schema) {
  if (!USE_VOLATILE) return schema
  if (typeof schema.volatile === 'function') return schema.volatile()
  schema.meta = { ...schema.meta, volatile: true }
  return schema
}

/**
 * 判定注入的 settings 服务属于哪一代接口。
 * - `install-section`：0.1.2-alpha.2 ~ 0.1.6.x，服务带 `installSection(...)`；
 * - `volatile-config`：0.1.7-alpha.1 起（含 0.2.x），`installSection` 已删除，
 *   改由 `configure` + volatile Config 驱动；
 * - `unknown`：都不认识，界面配置不可用但上报照常工作。
 */
export function detectSettingsApi(settings) {
  // 0.1.x：注册表在 settings 服务上（installSection 方法或 register 方法），
  // 且模块提供 installSettingsSection helper。
  if (typeof settings?.installSection === 'function') return 'install-section'
  if (typeof settings?.register === 'function' && typeof dshSettings.installSettingsSection === 'function') {
    return 'install-section'
  }
  // 0.1.7+ / 0.2.x：settings.configure + volatile Config。
  if (typeof settings?.configure === 'function') return 'volatile-config'
  return 'unknown'
}

/**
 * 解析本插件在 profile 里的条目 id（0.1.7+ 的 describe/mutate 以它为 key）。
 * 运行中的 fiber 带着自己的 entry，这是唯一可靠来源。
 */
export function resolveEntryId(ctx) {
  const id = ctx?.fiber?.entry?.options?.id
  return typeof id === 'string' && id !== '' ? id : SETTINGS_NAMESPACE
}

/**
 * 把 volatile 引用还原成普通值（递归）。
 *
 * 0.1.7+ 的 Config 字段是 `{ get }` 冻结包装、内部快照会被 loader 原地替换，
 * 下游（上报、通知、会话判定）只认普通值；0.1.x 的组合层配置本来就是普通值，
 * 这里原样返回。缓存解包结果会拿到旧值，所以每次读取都重新解包。
 */
function unwrap(node) {
  if (node !== null && typeof node === 'object' && typeof node.get === 'function') {
    return unwrap(node.get())
  }
  if (Array.isArray(node)) return node.map(unwrap)
  if (node !== null && typeof node === 'object' && !node.meta) {
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, unwrap(value)]))
  }
  return node
}

/**
 * 事件通知配置段。
 *
 * 事件有四类和上报生命周期一一对应：
 * - `login`   ：会话建立（LOGIN 上报成功）——「谁在什么时候上线了」；
 * - `heartbeat`：每次心跳成功——默认关闭，5 分钟一封会把收件箱淹掉；
 * - `close`   ：CLOSE 上报成功——「正常下线」；
 * - `failure` ：上报失败——默认开启，且要连续失败 `failureStreak` 次才发，
 *   避免网络抖一下就惊动人。
 *
 * **总开关 `enabled` 默认 false**：发送邮件/消息是不可逆的外部副作用，
 * 装了插件就开始往外发信是不可接受的，必须显式打开。
 *
 * 收件人留空时不传 `to`，交由 dsh-wall-notifier 的 `defaultRecipients` 兜底，
 * 便于把地址集中配在通知插件里。
 */
const Notify = Schema.object({
  enabled: Schema.boolean().default(false),
  events: Schema.object({
    login: Schema.boolean().default(true),
    heartbeat: Schema.boolean().default(false),
    close: Schema.boolean().default(true),
    failure: Schema.boolean().default(true),
  }).default({}),
  /** 走哪条通道：`mail` 邮件 / `im` 消息 / `both` 都发 */
  channel: Schema.union(['mail', 'im', 'both']).default('mail'),
  /** 连续失败达到该次数才发第一条失败告警 */
  failureStreak: Schema.number().default(2).min(1),
  /** 同一事件两次通知的最小间隔（秒）；0 表示不节流 */
  minIntervalSec: Schema.number().default(300).min(0),
  subjectPrefix: Schema.string().default('[DSH]'),
  mail: Schema.object({ to: Schema.array(String).default([]) }).default({}),
  im: Schema.object({ to: Schema.array(String).default([]) }).default({}),
}).default({})

/**
 * OIDC 鉴权段（与 dsh-oidc-sso 对齐）。
 *
 * 后端资源服务只认 RS256/JWKS 验签的 access_token，不再提供静态共享 token；
 * 插件在 CLI/headless 场景走口令直登换 access_token，refresh_token 轮换，
 * 账号口令不落盘。`issuer`/`clientId` 有本地默认值，凭据缺省时插件不连管控端，
 * 宿主照常工作。
 */
const Oidc = Schema.object({
  issuer: Schema.string().default(DEFAULT_ISSUER),
  clientId: Schema.string().default(DEFAULT_CLIENT_ID),
  username: Schema.string().default(undefined),
  password: Schema.string().role('secret').default(undefined),
}).default({})

/**
 * 插件配置（Schemastery Schema）。
 *
 * 同一份 Schema 既用于 cordis 组合层（`cordis.patch.yml`），
 * 也用于 settings 命名空间，保证两处校验规则完全一致。
 *
 * @typedef {object} Config
 * @property {boolean} enabled 总开关
 * @property {string} serverUrl 服务端地址，如 http://localhost:8080
 * @property {object} oidc OIDC 鉴权（issuer/clientId/username/password）
 * @property {string} apiKey 上报携带的 API Key（仅落库审计，不参与鉴权）
 * @property {string} clientId 客户端唯一标识（硬件 MAC）；留空自动探测本机 MAC
 * @property {string} userId 用户 ID
 * @property {string} userName 用户名
 * @property {string} department 部门
 * @property {string} tenantId 租户 ID
 * @property {string} clientVersion 客户端版本号；留空取插件版本
 * @property {number} heartbeatInterval 心跳间隔（秒），默认 300
 * @property {number} requestTimeout 单次上报超时（毫秒），默认 5000
 * @property {number} maxAttempts 单次上报最大尝试次数（含首次），默认 3
 * @property {number} retryBaseDelay 重试基础退避（毫秒，指数退避），默认 1000
 * @property {boolean} reportOnClose 关闭时上报 CLOSE
 * @property {boolean} reportOnlineDuration 是否上报真实在线时长；关闭时固定上报 0
 * @property {'host'|'window'} sessionScope 会话跟随宿主进程还是浏览器窗口
 * @property {number} windowGraceSec window 模式下窗口全关后判定下线的宽限期（秒）
 * @property {object} notify 事件通知（发出邮件/消息），enabled 默认 false
 */
// 所有用户可编辑字段都标 volatile：DSH 0.1.7+ 的 settings 自动表单只投影 volatile
// 字段，且只有 volatile 变更才会原地写回运行中的 Config 引用（见 volatileField）。
// notify 是固定对象路径，整段标 volatile 即可，内部字段随父级获得可写性。
export const Config = Schema.object({
  enabled: volatileField(Schema.boolean().default(true)),
  serverUrl: volatileField(Schema.string().default('')),
  // 凭据字段的默认值必须是 `undefined` 而不是 `''`：settings 的 redactSecrets
  // 按 `value !== undefined` 判定「是否已配置」，给空串默认值会把「从没填过」
  // 在界面上显示成「已配置」，等于骗用户。
  oidc: volatileField(Oidc),
  apiKey: volatileField(Schema.string().role('secret').default(undefined)),
  clientId: volatileField(Schema.string().default('')),
  userId: volatileField(Schema.string().default('')),
  userName: volatileField(Schema.string().default('')),
  department: volatileField(Schema.string().default('')),
  tenantId: volatileField(Schema.string().default('')),
  clientVersion: volatileField(Schema.string().default('')),
  heartbeatInterval: volatileField(Schema.number().default(300).min(10)),
  requestTimeout: volatileField(Schema.number().default(5000).min(100)),
  maxAttempts: volatileField(Schema.number().default(3).min(1).max(10)),
  retryBaseDelay: volatileField(Schema.number().default(1000).min(0)),
  reportOnClose: volatileField(Schema.boolean().default(true)),
  reportOnlineDuration: volatileField(Schema.boolean().default(true)),
  /**
   * 会话生命周期跟谁走：
   * - `host`（默认）：宿主进程活着就算在线，CLOSE 在插件卸载/DSH 退出时上报；
   * - `window`：**关闭 DSH 页面窗口就上报 CLOSE 并停心跳**，重新打开页面再 LOGIN。
   *
   * 默认必须是 `host`：headless / CLI 部署根本不会有人打开浏览器，
   * 默认切到 `window` 会让这些部署永远不上报，属于静默破坏。
   */
  sessionScope: volatileField(Schema.union(['host', 'window']).default('host')),
  /**
   * `window` 模式下，最后一个页面关闭后等多久才判定下线。
   *
   * 不能为 0：浏览器 EventSource 断线会自动重连，刷新页面在宿主侧看到的
   * 就是「断开 + 重连」，宽限期是防止按一次 F5 就产生一对 CLOSE/LOGIN 的关键。
   */
  windowGraceSec: volatileField(Schema.number().default(10).min(1).max(600)),
  notify: volatileField(Notify),
})

/**
 * 改动这些字段必须重建会话（换后端、换身份、换心跳节奏）。
 * 其余字段（用户信息、超时与重试参数）可在当前会话内热更新，
 * 避免用户改一次姓名就在服务端多出一条会话记录。
 *
 * `sessionScope` 刻意**不在**此列：它决定「现在该不该有会话」，
 * 由 reconcile 按当前窗口状态收敛即可。若把它当关键字段，
 * host→window 切换会在有窗口开着时白白重建一次会话。
 */
const SESSION_CRITICAL_KEYS = ['enabled', 'serverUrl', 'oidc', 'clientId', 'heartbeatInterval']

/** OIDC 段内参与「重建会话」判定的子字段（换登录身份/签发方需重建） */
const OIDC_CRITICAL_KEYS = ['issuer', 'clientId', 'username', 'password']

/**
 * 判定关键字段是否变化。`oidc` 是对象段，按子字段逐项比较，
 * 避免普通对象引用每次解包都不同而误判为「变更」。
 */
function criticalChanged(previous, current) {
  for (const key of SESSION_CRITICAL_KEYS) {
    if (key === 'oidc') {
      const a = previous.oidc ?? {}
      const b = current.oidc ?? {}
      if (OIDC_CRITICAL_KEYS.some((sub) => a[sub] !== b[sub])) return true
    } else if (previous[key] !== current[key]) {
      return true
    }
  }
  return false
}

/**
 * Cordis 插件主体。
 *
 * 生命周期（对应 dsh-manager 后端三段式上报）：
 * - 激活（DSH 启动/登录）：上报 LOGIN（status=ONLINE），随后按 heartbeatInterval 周期上报 HEARTBEAT；
 * - 卸载（插件停用/重载，或 DSH 在进程内关闭）：尽力上报 CLOSE（status=CLOSED）。
 *
 * 强制退出（Windows taskkill、崩溃、断电）不会发出 CLOSE，
 * 由后端心跳超时（timeout-threshold，默认 15 分钟）兜底置 TIMEOUT。
 *
 * 配置可在运行时通过 `$DSH_HOME/settings.yaml` 的 `dsh-client-info:` 段修改，
 * 保存后热生效，无需重启 DSH。
 */
export async function apply(ctx, config) {
  // clientId 持久化目录：DSH 在 boot 时以服务形式提供 dshHomePath（$DSH_HOME
  // 或 ~/.dsh），作为可选能力用 ctx.get 读取并处理缺失。ctx 上没有 baseDir。
  const resolveHomePath = ctx.get('dshHomePath')
  const stateDir = resolveHomePath ? resolveHomePath() : undefined

  // MAC 与 IP 取自同一块非回环 IPv4 网卡，保证 clientId 与 userIp 语义一致。
  const { mac, ip: userIp } = detectNetworkIdentity()

  /** 当前生效的配置读取器；settings 服务缺失时退回组合层配置。
   * 每次读取都重新解包 volatile 包装：0.1.7+ 的内部快照会被 loader 原地替换，
   * 缓存解包结果会永远停在旧值。 */
  let source = () => unwrap(config)
  /** 桥路由读写的配置 key：0.1.x 是命名空间，0.1.7+/0.2.x 是 profile 条目 id */
  let settingsKey = SETTINGS_NAMESPACE

  /** 当前会话状态：null 表示未在上报 */
  let session = null
  /**
   * 与 Wall Harness Desk 客户端上报的互斥状态（见 `desk-coexist.js`）。
   * 只在「同一后端 + 客户端会话上报开着」时 `blocked=true`，此时不建会话。
   */
  let coexist = {
    blocked: false,
    reason: 'unchecked',
    clientInstalled: false,
    clientPath: '',
    clientBaseUrl: '',
    clientSessionReportEnabled: false,
    sameBackend: false,
    message: '尚未检测',
  }
  /** 上一次记录过的互斥原因，用于避免心跳周期里刷屏 */
  let loggedCoexistReason = ''
  /** 上一次生效的配置快照，用于判断变更类型 */
  let applied = null
  /** 串行化启停，避免热更新与卸载并发交叉 */
  let queue = Promise.resolve()

  /**
   * 读取 `dsh-wall-notifier` 服务；没装该插件时返回 undefined。
   *
   * 两条刻意的取舍：
   * 1. **不写进 `inject`**——那会让它成为硬依赖，没装通知插件的部署里
   *    本插件直接加载失败。上报是主业，通知只是可选项。
   * 2. **每次发送现取，而不是在 inject 回调里缓存引用**——cordis 撤销
   *    inject 子 fiber 早于插件自身的卸载回调，缓存的引用会在 CLOSE
   *    通知发出前就被清空（下线通知恰好是最该发出去的那条）。
   *    `ctx.get` 是惰性读取（`ctx.xxx` 属性访问才需要 inject 声明），
   *    因此这里能在卸载流程中仍拿到服务，也能在服务停用后自然拿到 undefined。
   */
  function notifyService() {
    return ctx.get('dshWallNotifier')
  }

  /**
   * 调用通知服务发送一次。
   *
   * `to` 为空时不传该字段，交给 dsh-wall-notifier 用其 `defaultRecipients` 兜底。
   * 服务缺失时返回 `{ ok:false }` 而不是抛错——调用方（EventNotifier）会把它
   * 降级成一条 WARN，不至于让上报主流程或插件卸载失败。
   */
  async function callNotify(kind, req) {
    const service = notifyService()
    if (service === undefined) {
      return { ok: false, detail: '未检测到 dsh-wall-notifier 插件，通知已跳过' }
    }
    const payload = Array.isArray(req.to) && req.to.length > 0 ? req : { ...req, to: undefined }
    return kind === 'mail' ? service.sendMail(payload) : service.sendMessage(payload)
  }

  /**
   * 事件通知器：判定、节流与渲染都在里面。
   *
   * 配置用函数惰性读取（`source().notify`），因此界面上改了通知配置
   * 下一次事件就生效，无需重建会话。
   */
  const notifier = new EventNotifier({
    getConfig: () => source().notify,
    logger: ctx.logger,
    send: {
      mail: (req) => callNotify('mail', req),
      im: (req) => callNotify('im', req),
    },
  })

  /**
   * 浏览器窗口在线追踪：`sessionScope='window'` 时驱动会话启停。
   *
   * 定时器走 `ctx.setTimeout`（timer 服务），这样插件卸载时宽限期定时器
   * 被自动回收，不会在进程退出后还挂着一个待执行的下线判定。
   */
  const presence = new PresenceTracker({
    graceMs: Math.max(0, (unwrap(config).windowGraceSec ?? 10) * 1000),
    logger: ctx.logger,
    setTimer: (fn, ms) => ctx.setTimeout(fn, ms),
    // 窗口开/关都只是「期望状态变了」，实际启停交给 reconcile 串行执行
    onOnline: () => scheduleReconcile('DSH 页面已打开'),
    onOffline: () => scheduleReconcile('DSH 页面已全部关闭'),
  })

  /**
   * 把一次收敛排到队列尾部。
   *
   * 必须走同一条 `queue`：窗口开关与配置保存可能同时发生，
   * 两条独立的启停流程交叉会产生「LOGIN 还没落地就发 CLOSE」之类的乱序。
   */
  function scheduleReconcile(reason) {
    queue = queue
      .then(async () => {
        const current = source()
        // window 模式之外，窗口开关不该影响会话
        if (current.sessionScope !== 'window') return
        ctx.logger.info(`[dsh-client-info] ${reason}，同步上报会话状态`)
        await reconcile(current)
      })
      .catch((error) => {
        ctx.logger.warn(`[dsh-client-info] 同步窗口状态失败：${error.message}`)
      })
  }

  /** settings 文档位置提示（仅用于日志可读性） */
  function settingsHint() {
    return ctx.get('settings')?.documentPath ?? '$DSH_HOME/settings.yaml'
  }

  /**
   * 检测客户端上报是否与本插件抢同一后端，并更新 `coexist`。
   *
   * <p>只读客户端的 `cloud.json`（`baseUrl` + `sessionReportEnabled`），不读凭据。
   * 判定失败一律 fail-open：读不懂新版配置时允许共存，不要让上报彻底停摆。
   */
  function refreshCoexist(current) {
    coexist = checkDeskConflict({
      serverUrl: current?.serverUrl,
      // 逃生阀：`DSH_CLIENT_INFO_DESK_GUARD=off` 时不做互斥（测试/特殊部署）
      disabled: process.env.DSH_CLIENT_INFO_DESK_GUARD === 'off',
    })
    if (coexist.reason !== loggedCoexistReason) {
      loggedCoexistReason = coexist.reason
      if (coexist.blocked) {
        ctx.logger.warn(`[dsh-client-info] ${coexist.message}`)
      } else if (coexist.reason === 'client-report-off') {
        ctx.logger.info(`[dsh-client-info] ${coexist.message}`)
      }
    }
    return coexist
  }

  /** 互斥状态作为 describe 的 `runtime` 回给设置页（每次带上实时检测结果） */
  function coexistRuntime() {
    refreshCoexist(source())
    // 客户端在我们运行期间被打开上报：这次刷新顺便收敛会话，不必等下一次心跳
    if (coexist.blocked && session !== null) {
      queue = queue
        .then(async () => {
          if (session === null) return
          ctx.logger.warn('[dsh-client-info] 客户端已接管会话上报，停止本插件上报')
          await stop()
        })
        .catch((error) => ctx.logger.warn(`[dsh-client-info] 停止上报失败：${error.message}`))
    }
    return { coexist }
  }

  /** 按当前配置构造 OIDC 会话（refresh_token 复用内存与落盘状态） */
  function createOidcSession(current) {
    const o = current.oidc ?? {}
    return new OidcSession({
      issuer: o.issuer,
      clientId: o.clientId,
      username: o.username,
      password: o.password,
      stateDir,
      logger: ctx.logger,
    })
  }

  /** 把配置里与上报身份相关的字段整理成 identity */
  async function buildIdentity(current) {
    const { clientId } = await resolveClientId(stateDir, current.clientId, {
      detectedMac: mac,
      logger: ctx.logger,
    })
    return {
      clientId,
      // apiKey 是请求体审计字段，不是鉴权凭据（后端 OidcTokenVerifier 只验 Bearer access_token）
      apiKey: current.apiKey,
      userId: current.userId,
      userName: current.userName,
      department: current.department,
      tenantId: current.tenantId,
      clientVersion: current.clientVersion || defaultVersion(),
      userIp,
    }
  }

  /** 启动一段新会话（LOGIN + 周期心跳）；不阻塞调用方 */
  async function start(current) {
    if (!current.enabled) {
      ctx.logger.info('[dsh-client-info] 已通过 enabled=false 关闭上报')
      return
    }
    // 与 Wall Harness Desk 客户端互斥：同一后端只能有一路上报，否则同机双会话
    if (refreshCoexist(current).blocked) {
      // 已在这里打过 WARN；不再建会话，也不发失败通知（这是配置冲突而非故障）
      return
    }
    const identity = await buildIdentity(current)
    const loginTime = new Date()
    const oidc = createOidcSession(current)
    const client = new ReportClient({
      serverUrl: current.serverUrl,
      tokenProvider: () => oidc.getAccessToken(),
      identity,
      loginTime,
      logger: ctx.logger,
      requestTimeout: current.requestTimeout,
      maxAttempts: current.maxAttempts,
      retryBaseDelay: current.retryBaseDelay,
    })

    const oidcReady = oidc.configured || oidc.hasStoredRefresh
    if (!client.ready || !oidcReady) {
      ctx.logger.warn(
        '[dsh-client-info] serverUrl 或 OIDC 凭据未配置，跳过上报；' +
          `可在 ${settingsHint()} 的 dsh-client-info 段填写后保存，无需重启`,
      )
      // 配置不完整也算一次失败：持续拿不到数据同样是故障，值得让管理员知道
      void notifier.report({
        reportType: 'LOGIN',
        ok: false,
        message: 'serverUrl/OIDC 凭据未配置，已跳过上报',
        identity,
      })
      return
    }

    ctx.logger.info(
      `[dsh-client-info] 上报已启用：clientId=${identity.clientId}, userIp=${userIp}, ` +
        `version=${identity.clientVersion}, 心跳 ${current.heartbeatInterval}s → ${client.endpoint}`,
    )

    // LOGIN 刻意不 await：apply 与热更新回调都不应等待网络往返，
    // 否则服务端不可达时会把 DSH 启动或配置保存阻塞满超时 × 重试。
    const loginReported = client.sendDetailed('LOGIN').then((result) => {
      void notifier.report({ reportType: 'LOGIN', ok: result.ok, message: result.message, identity })
      return result.ok
    })

    // 先建好会话对象，心跳闭包读它的 reportOnlineDuration，
    // 使该开关在会话保持不变的前提下也能热更新生效。
    const active = {
      client,
      oidc,
      loginTime,
      loginReported,
      stopTimer: () => {},
      reportOnClose: current.reportOnClose,
      reportOnlineDuration: current.reportOnlineDuration,
    }

    // ctx.interval 由 timer 服务提供，返回的 disposer 用于热更新时精确回收
    active.stopTimer = ctx.interval(() => {
      // 用 IIFE 而不是把 async 回调交给 timer：心跳结果要触发通知，
      // 但绝不能让定时器等待发送完成（发信是慢 IO，等下去会让心跳节奏失真）
      void (async () => {
        // 客户端可能在我们运行期间被打开上报：每个心跳周期复查一次互斥状态
        if (refreshCoexist(source()).blocked) {
          queue = queue
            .then(async () => {
              if (session !== active) return
              ctx.logger.warn('[dsh-client-info] 客户端已接管会话上报，停止本插件上报')
              await stop()
            })
            .catch((error) => ctx.logger.warn(`[dsh-client-info] 停止上报失败：${error.message}`))
          return
        }
        const onlineDuration = active.reportOnlineDuration ? onlineDurationSeconds(loginTime) : 0
        const result = await client.sendDetailed('HEARTBEAT', { onlineDuration })
        void notifier.report({
          reportType: 'HEARTBEAT',
          ok: result.ok,
          message: result.message,
          identity: client.identity,
          onlineDuration,
        })
      })()
    }, current.heartbeatInterval * 1000)

    session = active
  }

  /** 结束当前会话（停心跳 + 尽力上报 CLOSE） */
  async function stop() {
    const active = session
    session = null
    if (!active) return
    active.stopTimer()
    if (!active.reportOnClose) return
    // 先等 LOGIN 落地，保证后端先建会话再收到关闭事件，避免 CLOSE 撞上 40401
    await active.loginReported
    const now = new Date()
    // 后端默认自行计算在线时长；关闭开关时按要求固定上报 0
    const onlineDuration = active.reportOnlineDuration
      ? onlineDurationSeconds(active.loginTime, now)
      : 0
    const result = await active.client.sendDetailed('CLOSE', { closeTime: now, onlineDuration })
    // 这里**要** await 通知：卸载完成后进程可能立刻退出，不等就等于不发。
    await notifier.report({
      reportType: 'CLOSE',
      ok: result.ok,
      message: result.message,
      identity: active.client.identity,
      onlineDuration,
    })
  }

  /**
   * 当前配置下「是否应该有一段活跃会话」。
   *
   * `window` 模式把浏览器页面的存在作为额外前提——这正是「关闭 DSH 页面
   * 就上报下线」的判定点。
   */
  function sessionDesired(current) {
    if (!current.enabled) return false
    if (current.sessionScope === 'window') return presence.online
    return true
  }

  /**
   * 把实际会话状态收敛到期望状态（幂等）。
   *
   * 配置变更与窗口开关都汇聚到这里，避免两套启停逻辑各自为政。
   */
  async function reconcile(current) {
    const want = sessionDesired(current)
    if (want && session === null) {
      await start(current)
    } else if (!want && session !== null) {
      await stop()
    }
  }

  /**
   * 配置变更处理：会话关键字段变化则重建会话，其余字段在当前会话内热更新。
   * 所有操作串到同一条队列上，避免并发交叉。
   */
  function onChange() {
    queue = queue
      .then(async () => {
        const current = source()
        const previous = applied
        applied = current

        // 宽限期是纯参数，改了立即生效。必须放在 mustRestart 分支**之前**，
        // 否则首次安装（走重建分支后 return）会漏掉 settings 里的用户覆盖值。
        presence.graceMs = Math.max(0, (current.windowGraceSec ?? 10) * 1000)

        // 首次安装、或关键字段变化 → 重建会话
        const mustRestart = previous === null || criticalChanged(previous, current)
        if (mustRestart) {
          if (previous !== null) {
            ctx.logger.info('[dsh-client-info] 配置已变更，重建上报会话')
          }
          await stop()
          // window 模式下若此刻没有页面开着，就该保持无会话，等页面打开再 LOGIN
          await reconcile(current)
          return
        }

        // 非关键字段 → 就地热更新，不制造新会话
        if (session) {
          Object.assign(session.client.identity, {
            apiKey: current.apiKey,
            userId: current.userId,
            userName: current.userName,
            department: current.department,
            tenantId: current.tenantId,
            clientVersion: current.clientVersion || defaultVersion(),
          })
          session.client.requestTimeout = current.requestTimeout
          session.client.maxAttempts = Math.max(1, current.maxAttempts)
          session.client.retryBaseDelay = Math.max(0, current.retryBaseDelay)
          session.reportOnClose = current.reportOnClose
          session.reportOnlineDuration = current.reportOnlineDuration
          ctx.logger.info('[dsh-client-info] 上报参数已热更新（会话保持不变）')
        }

        // sessionScope 可能刚被切换（它不算关键字段），这里按当前窗口状态收敛
        await reconcile(current)
      })
      // 队列自身的异常不应外溢成未处理拒绝，也不能中断后续变更
      .catch((error) => {
        ctx.logger.warn(`[dsh-client-info] 应用配置变更失败：${error.message}`)
      })
  }

  // 接入 settings 服务，两代接口并存：
  // - 0.1.2-alpha.2 ~ 0.1.6.x：服务带 installSection，显式注册命名空间；
  // - 0.1.7-alpha.1 起（含 0.2.x）：installSection 已删除，volatile 字段变更由
  //   loader 原地写回 Config 引用并广播 loader/volatile-update，这里只需重新对账。
  // 缺失 settings 时（非 DSH 宿主/headless）整段不执行，下面兜底 onChange() 启动一次。
  // 世代判定以「模块导出」为准：0.1.x 提供 installSettingsSection helper，0.2.x 删除了它。
  // 不能用 ctx.get('settings') 判断——settings 不在 inject 列表里，cordis 的守卫会拦下。
  if (typeof dshSettings.installSettingsSection === 'function') {
    // 0.1.x：helper 内部自己 ctx.inject(['settings'], ...)，直接用插件 ctx 调用即可，
    // 不能再套一层 inject，否则同一 fiber 上重复注入导致命名空间注册不上。
    settingsKey = SETTINGS_NAMESPACE
    dshSettings.installSettingsSection(ctx, SETTINGS_NAMESPACE, Config, config, {
      setSource: (current) => {
        source = current
      },
      onChange,
    })
  } else {
    // 0.1.7+ / 0.2.x：settings.configure + volatile Config。
    ctx.inject(['settings'], (sctx) => {
      const settings = sctx.settings
      if (detectSettingsApi(settings) !== 'volatile-config') {
        ctx.logger.warn(
          '[dsh-client-info] 未识别的 settings 服务接口，界面配置暂不可用；上报仍按组合层配置工作',
        )
        return
      }
      // 新世代按条目 id 寻址，桥路由要跟着切
      settingsKey = resolveEntryId(ctx)
      // 本插件自带页面：声明 auto:false，避免再生成一份同构的自动表单
      sctx.effect(() => settings.configure({ auto: false }, ctx.fiber))
      // volatile 字段已原地写回 config 引用，这里只重新对账。
      sctx.on('loader/volatile-update', () => {
        void onChange()
      })
    })
  }

  // 注册浏览器配置界面所需的桥路由。
  // webServer 是**可选**依赖：headless / CLI 场景没有 Web 服务，插件照常上报。
  ctx.inject(['webServer'], (wctx) => {
    wctx.effect(() =>
      registerBridgeRoutes(wctx, {
        // 延迟求值：路由注册时 settings 可能还没就绪，真实键要等注入回调跑完
        settingsKey: () => settingsKey,
        // 连接测试：拿当前已保存的配置发一次真实 LOGIN，把后端返回的业务码交回界面
        probe: async () => {
          const current = source()
          const oidc = createOidcSession(current)
          const oidcReady = oidc.configured || oidc.hasStoredRefresh
          if (!current.serverUrl || !oidcReady) {
            return { reachable: false, message: '请先填写服务端地址与 OIDC 登录凭据并保存' }
          }
          const identity = await buildIdentity(current)
          const probeClient = new ReportClient({
            serverUrl: current.serverUrl,
            tokenProvider: () => oidc.getAccessToken(),
            identity,
            loginTime: new Date(),
            logger: ctx.logger,
            requestTimeout: current.requestTimeout,
            // 测试连接只试一次，让用户立刻看到结果而不是等重试退避
            maxAttempts: 1,
            retryBaseDelay: 0,
          })
          const result = await probeClient.attempt('LOGIN', {})
          return {
            reachable: result.ok,
            code: result.code,
            message: result.ok ? '连接成功，服务端已接受上报' : result.message,
            clientId: identity.clientId,
            userIp,
            endpoint: probeClient.endpoint,
          }
        },
        // 通知测试：按当前**已保存**的通知配置发一条测试消息。
        // 由宿主发起，凭据不出本机；总开关关闭时也能发（否则无从验证通道），
        // 但自动事件仍严格受开关约束。
        notifyTest: async () => {
          const result = await notifier.test()
          return {
            ok: result.ok,
            channel: result.channel,
            message: result.ok ? `测试通知已发送（${result.detail ?? '已发送'}）` : result.detail,
          }
        },
        // 窗口在线感知：浏览器每开一个 DSH 页面就接一条 SSE，关闭即断开。
        // 无条件注册（不看 sessionScope）——用户可能在页面开着时才切到
        // window 模式，届时若没有连接就无从判定在线，只能等下次刷新。
        presence: {
          attach: (id) => presence.attach(id),
          detach: (id) => presence.detach(id),
        },
        // 互斥状态随 describe 回给设置页：前端据此显示「已被客户端挡住」的提示
        describeExtras: () => coexistRuntime(),
      }),
    )
    // 「重新检测」：用户在客户端关掉会话上报后点一下，立刻重新对账并建会话，
    // 不必等下一次心跳或重启 DSH。单独注册（共享桥没有这个语义）。
    wctx.effect(() => {
      const dispose = wctx.webServer.register({
        kind: 'exact',
        path: `${BRIDGE_PREFIX}/coexist-retry`,
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) {
            return sendJson(res, 403, { ok: false, code: 'forbidden', message: '仅允许本机访问' })
          }
          if (req.method !== 'POST') {
            return sendJson(res, 405, {
              ok: false,
              code: 'method-not-allowed',
              message: '仅支持 POST',
            })
          }
          const run = queue.then(async () => {
            const current = source()
            refreshCoexist(current)
            await reconcile(current)
          })
          queue = run.catch((error) => {
            ctx.logger.warn(`[dsh-client-info] 重新检测失败：${error.message}`)
          })
          await queue
          sendJson(res, 200, { ok: !coexist.blocked, coexist })
        },
      })
      return typeof dispose === 'function' ? dispose : undefined
    })
  })

  // 没有 settings 服务时上面的注入回调不会触发 onChange，这里兜底启动一次
  if (applied === null) onChange()

  // 卸载回调：停心跳并尽力上报 CLOSE（排在队列尾部，保证与热更新不交叉）
  return async () => {
    // 先释放追踪器：卸载中途若有页面断开，不应再触发一次 reconcile
    // 去和下面的 stop() 抢同一段会话。它刻意不发 onOffline。
    presence.dispose()
    queue = queue.then(() => stop())
    await queue
  }
}
