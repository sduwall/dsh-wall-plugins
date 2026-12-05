/**
 * 事件通知：把客户端上报的生命周期事件（上线 / 心跳 / 下线 / 上报失败）
 * 通过 `dsh-wall-notifier` 的服务发出邮件或消息。
 *
 * 为什么单独成文件：这一层的判定逻辑（事件开关、连续失败阈值、节流、
 * 渲染）全部是与 Cordis 无关的纯逻辑，抽出来后可以在没有宿主的环境中
 * 直接测试，宿主侧（`src/index.js`）只负责「把服务接进来 + 在事件点调用」。
 *
 * 本模块**不直接依赖** dsh-wall-notifier：发送能力由构造时注入的
 * `send.mail` / `send.im` 提供，宿主接入不到服务时注入一个恒失败的实现即可，
 * 判定逻辑完全不受影响。
 *
 * @module
 */

import { formatTime } from './report-client.js'

/** 可通知的事件（配置里 `notify.events` 的键即这些） */
export const NOTIFY_EVENTS = ['login', 'heartbeat', 'close', 'failure']

/** 事件中文名，用于渲染与日志 */
export const EVENT_LABELS = {
  login: '客户端上线',
  heartbeat: '心跳',
  close: '客户端下线',
  failure: '上报失败',
}

/** 上报类型 → 事件名（失败一律归入 `failure`） */
export const REPORT_TYPE_EVENTS = {
  LOGIN: 'login',
  HEARTBEAT: 'heartbeat',
  CLOSE: 'close',
}

/**
 * 通知配置的默认值。
 *
 * 单独导出是为了给宿主兜底（`config.notify` 缺段时）与测试共用一份。
 * 注意 `enabled` 默认 **false**：发送是外部副作用，未经显式确认的部署
 * 不应该因为装了插件就开始往外发邮件。
 */
export const DEFAULT_NOTIFY_CONFIG = {
  enabled: false,
  events: {
    login: true,
    heartbeat: false,
    close: true,
    failure: true,
  },
  channel: 'mail',
  failureStreak: 2,
  minIntervalSec: 300,
  subjectPrefix: '[DSH]',
  mail: { to: [] },
  im: { to: [] },
}

/** 收件人列表：把每项里可能混入的分隔符拆开，去空白去空项 */
export function parseRecipients(value) {
  const list = Array.isArray(value) ? value : [value]
  return list
    .flatMap((item) => String(item ?? '').split(/[\n,;；]/))
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

/** 把秒渲染成「1 小时 23 分 5 秒」 */
export function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (hours > 0) return `${hours} 小时 ${minutes} 分 ${secs} 秒`
  if (minutes > 0) return `${minutes} 分 ${secs} 秒`
  return `${secs} 秒`
}

/** 取整：非法值回落到 fallback，负数归零 */
function positive(value, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(0, Math.floor(parsed))
}

/**
 * 归一化通知配置，容忍缺段与部分字段缺失。
 *
 * 配置来自 settings 用户层，`notify` 整段或其中子段都可能没写，
 * 逐个字段兜底比要求用户写全要省事得多。
 *
 * @param {object} [raw]
 * @returns {object} 与 DEFAULT_NOTIFY_CONFIG 同形的完整配置
 */
export function normalizeNotifyConfig(raw) {
  const input = raw ?? {}
  const events = input.events ?? {}
  return {
    enabled: input.enabled === true,
    events: {
      login: events.login !== false,
      heartbeat: events.heartbeat === true,
      close: events.close !== false,
      failure: events.failure !== false,
    },
    // 未知通道一律回落 mail，避免拿到一个没人认的字符串
    channel: ['mail', 'im', 'both'].includes(input.channel) ? input.channel : 'mail',
    failureStreak: Math.max(1, positive(input.failureStreak, DEFAULT_NOTIFY_CONFIG.failureStreak)),
    minIntervalSec: positive(input.minIntervalSec, DEFAULT_NOTIFY_CONFIG.minIntervalSec),
    subjectPrefix:
      typeof input.subjectPrefix === 'string' ? input.subjectPrefix : DEFAULT_NOTIFY_CONFIG.subjectPrefix,
    mail: { to: parseRecipients(input.mail?.to) },
    im: { to: parseRecipients(input.im?.to) },
  }
}

/**
 * 判定本次要不要发。
 *
 * 三条闸门，任一不满足就不发：
 * 1. `notify.enabled` 总开关（关了就完全不发，这是用户要求的硬开关）；
 * 2. 该事件在 `notify.events` 里是否勾选；
 * 3. 节流与连续失败阈值——心跳每 5 分钟一次、失败每次上报都来一条，
 *    不过滤会把收件箱刷爆，反而让人忽略真正的告警。
 *
 * 状态更新由调用方按返回的 `next` 执行，本函数是纯函数。
 *
 * @param {object} args
 * @param {string} args.event 事件名（NOTIFY_EVENTS 之一）
 * @param {boolean} args.ok 对应上报是否成功（failure 事件恒为 false）
 * @param {object} args.state 当前状态 `{ lastSent, failureStreak }`
 * @param {number} args.now 当前时间戳（毫秒）
 * @param {object} args.config 已归一化的通知配置
 * @returns {{ send: boolean, reason: string, streak?: number, next?: object }}
 */
export function planNotify({ event, ok, state, now, config }) {
  if (config.enabled !== true) return { send: false, reason: 'disabled' }
  if (!NOTIFY_EVENTS.includes(event)) return { send: false, reason: 'unknown-event' }

  // 连续失败计数：成功则清零，失败则累加（本次结果已计入 streak）
  const previous = Number.isFinite(state.failureStreak) ? state.failureStreak : 0
  const streak = ok === true ? 0 : previous + 1
  const next = { ...state, failureStreak: streak }

  if (config.events[event] !== true) return { send: false, reason: 'event-off', streak, next }

  // 失败阈值：连续失败达到指定次数才报，避免偶发抖动就惊动人
  if (event === 'failure' && streak < config.failureStreak) {
    return { send: false, reason: 'below-streak', streak, next }
  }

  // 节流：同一事件的两次通知之间至少间隔 minIntervalSec
  const minInterval = config.minIntervalSec
  const last = state.lastSent?.[event]
  if (minInterval > 0 && Number.isFinite(last) && now - last < minInterval * 1000) {
    return { send: false, reason: 'throttled', streak, next }
  }

  return { send: true, reason: 'ok', streak, next: { ...next, lastSent: { ...next.lastSent, [event]: now } } }
}

/**
 * 把一次事件渲染成邮件/消息的主题与正文。
 *
 * 正文刻意做成**纯文本**：要走邮件、群机器人、自建 HTTP 三类通道，
 * 只有纯文本在哪儿都能原样显示（notifier 对不支持的格式会降级，
 * 但降级后排版就由不得我们了）。
 *
 * @param {string} event 事件名
 * @param {object} [detail] 事件上下文
 * @param {boolean} [detail.ok] 对应上报是否成功
 * @param {string} [detail.reportType] LOGIN / HEARTBEAT / CLOSE
 * @param {string} [detail.message] 失败原因或服务端回执
 * @param {string} [detail.time] 已格式化时间，缺省取当前时间
 * @param {object} [detail.identity] clientId / userId / userName / department / tenantId / userIp / clientVersion
 * @param {number} [detail.onlineDuration] 在线时长（秒）
 * @param {string} [detail.subjectPrefix] 主题前缀
 * @returns {{ subject: string, body: string }}
 */
export function renderEvent(event, detail = {}) {
  const label = EVENT_LABELS[event] ?? event
  const ok = detail.ok !== false
  const stamp = detail.time ?? formatTime(new Date())
  const identity = detail.identity ?? {}
  const prefix = typeof detail.subjectPrefix === 'string' ? detail.subjectPrefix : ''
  const headline = ok ? label : `${label}（${detail.reportType ?? '上报'}失败）`
  const who = identity.userName ?? identity.userId ?? ''
  const subject = `${prefix} ${headline}${who === '' ? '' : ` · ${who}`}`.trim()

  const lines = [`事件：${headline}`, `时间：${stamp}`]
  const person = [identity.userName, identity.userId].filter((v) => typeof v === 'string' && v !== '')
  if (person.length > 0) lines.push(`用户：${person.join('（')}${person.length > 1 ? '）' : ''}`)
  const org = [identity.department, identity.tenantId].filter((v) => typeof v === 'string' && v !== '')
  if (org.length > 0) lines.push(`组织：${org.join(' · ')}`)
  lines.push(
    `主机：clientId=${identity.clientId ?? '-'} · IP=${identity.userIp ?? '-'} · 版本=${identity.clientVersion ?? '-'}`,
  )
  if (Number.isFinite(detail.onlineDuration)) {
    lines.push(`在线时长：${formatDuration(detail.onlineDuration)}`)
  }
  if (detail.reportType !== undefined) lines.push(`上报类型：${detail.reportType}`)
  lines.push(ok ? '结果：上报成功' : `结果：上报失败${detail.message ? ` — ${detail.message}` : ''}`)
  return { subject, body: lines.join('\n') }
}

/**
 * 事件通知器：串接「判定 → 渲染 → 发送」，并持有节流状态。
 *
 * 状态（`lastSent` / `failureStreak`）跨事件保留，所以一个实例应当覆盖
 * 一整段会话，而不是每次上报新建一个。
 */
export class EventNotifier {
  /**
   * @param {object} options
   * @param {() => object} [options.getConfig] 读取当前 `notify` 配置（配置可热更新，故用函数）
   * @param {{ mail?: Function, im?: Function }} options.send 发送实现，返回 `{ ok, detail? }` 或抛错
   * @param {object} [options.logger]
   * @param {() => number} [options.now] 时间源，测试用
   */
  constructor({ getConfig = () => ({}), send, logger, now = () => Date.now() } = {}) {
    this.getConfig = () => normalizeNotifyConfig(getConfig())
    this.send = send ?? {}
    this.logger = logger
    this.now = now
    /** @type {Record<string, number>} 每个事件上次发出的时间戳 */
    this.lastSent = {}
    /** 连续失败次数 */
    this.failureStreak = 0
    // 串行化发送：心跳可能并发触发，而发信是慢 IO，并发只会互相排队更久
    this.queue = Promise.resolve()
  }

  /**
   * 一次上报结束后调用：由结果推导事件、判定、渲染并发送。
   *
   * 不抛异常、不阻塞调用方——通知是旁路，失败只记 WARN，绝不能
   * 因为发不出去而把上报主流程或插件卸载拖住。
   *
   * @param {object} outcome
   * @param {'LOGIN'|'HEARTBEAT'|'CLOSE'} outcome.reportType
   * @param {boolean} outcome.ok 上报是否成功
   * @param {string} [outcome.message] 失败原因
   * @param {object} [outcome.identity]
   * @param {number} [outcome.onlineDuration]
   * @param {Date} [outcome.time]
   * @returns {Promise<{ sent: boolean, reason: string }>}
   */
  report(outcome) {
    const ok = outcome?.ok === true
    const event = ok === false ? 'failure' : REPORT_TYPE_EVENTS[outcome.reportType]
    const detail = {
      ...outcome,
      reportType: outcome.reportType,
      identity: outcome.identity,
      onlineDuration: outcome.onlineDuration,
    }
    return this.dispatch(event, { ok, ...detail })
  }

  /**
   * 手动测试：无视开关、事件勾选与节流，立刻发一条。
   *
   * 「测试」是用户显式点击的动作，还被 `enabled=false` 挡住就无从验证
   * 通道配得对不对了——真正会被误触发的是自动事件，那部分仍受全部闸门约束。
   *
   * @returns {Promise<{ ok: boolean, detail?: string, message?: string, channel?: string }>}
   */
  async test() {
    const config = this.getConfig()
    const now = this.now()
    const rendered = renderEvent('test', {
      ok: true,
      reportType: 'TEST',
      time: formatTime(new Date(now)),
      subjectPrefix: config.subjectPrefix,
      message: '这是一条测试通知，用于验证通道与收件人配置是否正确',
    })
    const result = await this.deliver(config, {
      subject: rendered.subject,
      body: `${rendered.body}\n说明：这是一条测试通知，用于验证通道与收件人配置是否正确。`,
    })
    return { ...result, channel: config.channel }
  }

  /** 判定并（若通过）入队发送 */
  dispatch(event, detail) {
    if (event === undefined) return Promise.resolve({ sent: false, reason: 'unknown-event' })
    const config = this.getConfig()
    const verdict = planNotify({
      event,
      ok: detail.ok !== false,
      state: { lastSent: this.lastSent, failureStreak: this.failureStreak },
      now: this.now(),
      config,
    })
    // 状态（含连续失败计数）无论发不发都要推进，否则阈值永远达不到
    this.lastSent = verdict.next?.lastSent ?? this.lastSent
    this.failureStreak = verdict.next?.failureStreak ?? this.failureStreak
    if (verdict.send !== true) return Promise.resolve({ sent: false, reason: verdict.reason })

    const rendered = renderEvent(event, { ...detail, subjectPrefix: config.subjectPrefix })
    this.queue = this.queue
      .then(async () => {
        const result = await this.deliver(config, rendered)
        if (result.ok) {
          this.logger?.info?.(`[dsh-client-info] 已发出「${EVENT_LABELS[event] ?? event}」通知`)
        } else {
          this.logger?.warn?.(
            `[dsh-client-info] 「${EVENT_LABELS[event] ?? event}」通知发送失败：${result.detail ?? '未知原因'}`,
          )
        }
        return result
      })
      .catch((error) => {
        // 发送实现抛异常（服务缺失、凭据错误等）只降级为 WARN
        this.logger?.warn?.(
          `[dsh-client-info] 「${EVENT_LABELS[event] ?? event}」通知发送异常：${errorText(error)}`,
        )
        return { ok: false, detail: errorText(error) }
      })
    return this.queue.then(() => ({ sent: true, reason: 'ok' }))
  }

  /**
   * 按通道投递。
   *
   * `to` 留空时**不传**该字段，交给 dsh-wall-notifier 用其
   * `defaultRecipients` 兜底——收件人集中配在通知插件里更合理，
   * 这里只负责「要覆盖时用我的」。
   */
  async deliver(config, rendered) {
    // `to` 留空时**整个字段都不传**：dsh-wall-notifier 的 sendMail/sendMessage
    // 见到空 to 会回落到它的 defaultRecipients，传空数组则会被当成「发空信」
    const withTo = (list) => (list.length > 0 ? { to: list } : {})
    const tasks = []
    if (config.channel === 'mail' || config.channel === 'both') {
      tasks.push(this.attempt(this.send.mail, { ...rendered, ...withTo(config.mail.to) }))
    }
    if (config.channel === 'im' || config.channel === 'both') {
      tasks.push(this.attempt(this.send.im, { ...rendered, ...withTo(config.im.to) }))
    }
    if (tasks.length === 0) return { ok: false, detail: '未选择任何通知通道' }
    const results = await Promise.all(tasks)
    const failed = results.filter((item) => item.ok !== true)
    if (failed.length === 0) {
      return { ok: true, detail: results.map((item) => item.detail).filter(Boolean).join(' / ') || '已发送' }
    }
    return {
      ok: false,
      detail: failed.map((item) => item.detail).filter(Boolean).join(' / ') || '发送失败',
    }
  }

  /** 包一层：发送实现抛异常转成 `{ ok:false }`，不让异常逃到调用方 */
  async attempt(impl, req) {
    if (typeof impl !== 'function') return { ok: false, detail: '通知服务不可用' }
    try {
      const result = await impl(req)
      if (result === undefined) return { ok: true }
      return { ok: result.ok !== false, detail: result.detail ?? result.message }
    } catch (error) {
      return { ok: false, detail: errorText(error) }
    }
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}
