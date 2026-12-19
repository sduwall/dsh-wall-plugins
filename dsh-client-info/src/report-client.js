import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'

/** dsh-manager 后端统一上报接口路径（见 dsh-manager-backend ReportController） */
export const REPORT_PATH = '/api/v1/client/session/report'

/** 客户端会话唯一标识持久化文件名（位于 DSH profile 数据目录） */
const STATE_FILE = 'dsh-client-info.json'

/**
 * 后端统一错误码（见 dsh-manager-backend ErrorCode）。
 * 后端一律返回 HTTP 200 + JSON 信封，业务结果只看 code。
 */
export const ERROR_CODE = {
  SUCCESS: 0,
  PARAM_INVALID: 40001,
  AUTH_FAILED: 40101,
  SESSION_NOT_FOUND: 40401,
  MODEL_NOT_FOUND: 40402,
  INTERNAL_ERROR: 50001,
}

/**
 * 各字段的后端列宽上限（见 sql/20260820/tables.sql）。
 * 超长会被 MySQL 截断或直接报错，故在客户端先行截断。
 */
export const FIELD_LIMITS = {
  clientId: 64,
  apiKey: 128,
  userId: 64,
  userName: 128,
  department: 128,
  tenantId: 64,
  userIp: 45,
  clientVersion: 32,
}

/** exceptionInfo 单条上限 8KB（后端 ExceptionTruncator.MAX_BYTES，按 UTF-8 字节） */
export const EXCEPTION_INFO_MAX_BYTES = 8 * 1024

const SHANGHAI_TIME_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

/**
 * 将 Date 格式化为 Asia/Shanghai 时区的 `yyyy-MM-dd HH:mm:ss`，
 * 与后端 ReportRequest 的 @JsonFormat 约定保持一致。
 *
 * @param {Date} [date] 待格式化时间，默认当前时间
 * @returns {string}
 */
export function formatTime(date = new Date()) {
  const map = Object.fromEntries(SHANGHAI_TIME_FMT.formatToParts(date).map((part) => [part.type, part.value]))
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second}`
}

/** 按字符数截断字符串到列宽上限；非字符串原样返回。 */
function clamp(value, max) {
  if (typeof value !== 'string' || value.length <= max) return value
  return value.slice(0, max)
}

/**
 * 按 UTF-8 字节截断 exceptionInfo 到 8KB，避免切断多字节字符。
 * 后端也会截断，这里提前做以减少无效传输。
 *
 * @param {string} [info]
 * @returns {string|undefined}
 */
export function truncateExceptionInfo(info) {
  if (typeof info !== 'string' || info === '') return undefined
  const buf = Buffer.from(info, 'utf8')
  if (buf.length <= EXCEPTION_INFO_MAX_BYTES) return info
  let end = EXCEPTION_INFO_MAX_BYTES - 3
  // 回退到完整 UTF-8 字符边界（0b10xxxxxx 是续接字节）
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  return `${buf.subarray(0, end).toString('utf8')}...`
}

/** 是否为合法 MAC（与后端 MacUtils 的三种格式一致） */
export function isValidMac(mac) {
  if (typeof mac !== 'string' || mac.trim() === '') return false
  return /^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/.test(mac) || /^[0-9A-Fa-f]{12}$/.test(mac)
}

/** 全零 MAC 属于占位值（回环/未就绪网卡），不可作为硬件标识 */
function isZeroMac(mac) {
  return typeof mac === 'string' && mac.replace(/[:-]/g, '') === '000000000000'
}

/**
 * 探测本机网络身份：优先取「同一块非回环 IPv4 网卡」的 MAC 与 IP，
 * 保证上报的 clientId(MAC) 与 userIp 来自同一接口、语义一致。
 *
 * 为跨重启稳定，在多网卡场景按接口名排序后取第一个可用项，
 * 而不是依赖 `os.networkInterfaces()` 的枚举顺序。
 *
 * @returns {{ mac: string|undefined, ip: string }}
 */
export function detectNetworkIdentity() {
  const interfaces = os.networkInterfaces()
  const candidates = []
  for (const name of Object.keys(interfaces).sort()) {
    for (const item of interfaces[name] ?? []) {
      if (item.family !== 'IPv4' || item.internal) continue
      candidates.push({ name, mac: item.mac, ip: item.address })
    }
  }
  const withMac = candidates.find((c) => isValidMac(c.mac) && !isZeroMac(c.mac))
  if (withMac) return { mac: withMac.mac, ip: withMac.ip }
  // 有 IP 但拿不到可用 MAC：IP 仍可上报，MAC 交由调用方回退
  if (candidates.length) return { mac: undefined, ip: candidates[0].ip }
  return { mac: undefined, ip: '127.0.0.1' }
}

/**
 * 获取本机首个非回环 IPv4 地址；取不到时回退 `127.0.0.1`。
 * 后端 LOGIN 强校验 userIp 为合法 IPv4/IPv6。
 *
 * @returns {string}
 */
export function detectLocalIp() {
  return detectNetworkIdentity().ip
}

/**
 * 生成本地管理（locally administered）的伪 MAC，仅在探测不到真实网卡 MAC 时兜底。
 * 置第 2 位为 2（locally administered、unicast），避免与真实厂商 MAC 冲突。
 *
 * @returns {string} 形如 `02:1a:2b:3c:4d:5e`
 */
export function createFallbackMac() {
  const bytes = crypto.randomBytes(6)
  bytes[0] = (bytes[0] & 0xfe) | 0x02
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(':')
}

/**
 * 解析客户端唯一标识（clientId）。后端要求 clientId 必须是**硬件 MAC 地址**
 * （见 MacUtils / ReportDispatchService，格式非法直接 40001）。
 *
 * 优先级：配置显式指定 → 本机网卡 MAC → 已持久化的兜底伪 MAC → 新生成并持久化。
 * 真实 MAC 不写盘（它本身就稳定）；只有兜底伪 MAC 需要持久化以保证跨重启一致。
 *
 * @param {string} [baseDir] 持久化目录（DSH 中为 dshHomePath() 解析出的 Harness home）
 * @param {string} [configured] 配置指定的 clientId（必须是合法 MAC）
 * @param {object} [options]
 * @param {string} [options.detectedMac] 已探测到的本机 MAC（避免重复探测）。
 *   只要显式出现该键（哪怕值为 undefined）就以其为准，不再回退到实时探测，
 *   以便调用方与测试能精确控制「探测不到 MAC」这条兜底分支。
 * @param {object} [options.logger] 日志对象
 * @returns {Promise<{ clientId: string, source: 'config'|'hardware'|'fallback' }>}
 */
export async function resolveClientId(baseDir, configured = '', options = {}) {
  const { logger } = options
  if (configured) {
    if (!isValidMac(configured)) {
      // 不静默纠正：配置写错时后端会 40001，明确告警比悄悄换掉更好排查
      logger?.warn?.(
        `[dsh-client-info] 配置的 clientId ${JSON.stringify(configured)} 不是合法 MAC 地址，` +
          '后端将返回 40001；请改为 AA:BB:CC:DD:EE:FF / AA-BB-CC-DD-EE-FF / AABBCCDDEEFF 格式',
      )
    }
    return { clientId: clamp(configured, FIELD_LIMITS.clientId), source: 'config' }
  }

  const mac = 'detectedMac' in options ? options.detectedMac : detectNetworkIdentity().mac
  if (isValidMac(mac) && !isZeroMac(mac)) {
    return { clientId: clamp(mac, FIELD_LIMITS.clientId), source: 'hardware' }
  }

  // 探测不到真实 MAC：使用持久化的兜底伪 MAC，保证同一台机器跨重启标识稳定
  const dir = baseDir ?? path.join(os.homedir(), '.dsh')
  const file = path.join(dir, STATE_FILE)
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'))
    if (isValidMac(data.clientId)) return { clientId: data.clientId, source: 'fallback' }
  } catch {
    // 文件不存在或损坏时重新生成
  }
  const clientId = createFallbackMac()
  logger?.warn?.(
    `[dsh-client-info] 未探测到本机网卡 MAC，已生成兜底标识 ${clientId} 并持久化；` +
      '如需固定硬件标识请在配置中显式设置 clientId',
  )
  try {
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(file, JSON.stringify({ clientId, createdAt: new Date().toISOString() }, null, 2))
  } catch {
    // 持久化失败不阻断上报，本次使用内存中的标识
  }
  return { clientId, source: 'fallback' }
}

/**
 * 计算登录至今的在线时长（秒），非负。
 *
 * 后端默认由服务端自行计算 onlineDuration（client.report.online-duration-source=SERVER，
 * 客户端上报值被忽略）；仅当后端切到 CLIENT 模式时才采用本值。
 * 无论哪种模式，上报负值都会被判 40001，故这里保证 ≥0。
 *
 * @param {Date} loginTime 登录时间
 * @param {Date} [now] 当前时间
 * @returns {number}
 */
export function onlineDurationSeconds(loginTime, now = new Date()) {
  return Math.max(0, Math.floor((now.getTime() - loginTime.getTime()) / 1000))
}

/**
 * 构建上报请求体，字段与后端 ReportRequest DTO 一一对应。
 *
 * 后端校验分两层（见 ReportDispatchService 与各 ReportHandler）：
 * - 公共必填：reportType、clientId(MAC)、loginTime、reportTime
 * - LOGIN：userIp（合法 IPv4/IPv6）、clientVersion
 * - HEARTBEAT：clientVersion
 * - CLOSE：closeTime
 *
 * onlineDuration 已改为**可选**：默认（SERVER 模式）由后端按
 * reportTime/closeTime 与 loginTime 之差计算，客户端上报值被忽略；
 * 仅 CLIENT 模式采用上报值。为负则 40001。
 *
 * 空字段直接省略，避免向后端发送冗余 null；超长字段按列宽截断。
 *
 * @param {object} args
 * @param {'LOGIN'|'HEARTBEAT'|'CLOSE'} args.reportType 上报类型
 * @param {string} args.clientId 客户端唯一标识（硬件 MAC）
 * @param {string} [args.apiKey] 上报携带的 API Key（仅落库审计，不参与鉴权）
 * @param {string} [args.userId] 用户 ID
 * @param {string} [args.userName] 用户名
 * @param {string} [args.department] 部门
 * @param {string} [args.tenantId] 租户 ID
 * @param {string} [args.userIp] 用户 IP（LOGIN 必填）
 * @param {string} [args.clientVersion] 客户端版本号（LOGIN/HEARTBEAT 必填）
 * @param {Date} args.loginTime 客户端登录时间（会话唯一标识）
 * @param {Date} [args.closeTime] 关闭时间（CLOSE 必填）
 * @param {number} [args.onlineDuration] 在线时长（秒，可选且允许为 0）
 * @param {string} [args.exceptionInfo] 异常信息（仅 CLOSE 可选，8KB 截断）
 * @param {Date} [args.reportTime] 上报时间，默认当前时间
 * @returns {Record<string, string|number>}
 */
export function buildReportPayload({
  reportType,
  clientId,
  apiKey,
  userId,
  userName,
  department,
  tenantId,
  userIp,
  clientVersion,
  loginTime,
  closeTime,
  onlineDuration,
  exceptionInfo,
  reportTime = new Date(),
}) {
  const payload = {
    reportType,
    clientId: clamp(clientId, FIELD_LIMITS.clientId),
    loginTime: formatTime(loginTime),
    reportTime: formatTime(reportTime),
  }
  const optional = {
    apiKey: clamp(apiKey, FIELD_LIMITS.apiKey),
    userId: clamp(userId, FIELD_LIMITS.userId),
    userName: clamp(userName, FIELD_LIMITS.userName),
    department: clamp(department, FIELD_LIMITS.department),
    tenantId: clamp(tenantId, FIELD_LIMITS.tenantId),
    userIp: clamp(userIp, FIELD_LIMITS.userIp),
    clientVersion: clamp(clientVersion, FIELD_LIMITS.clientVersion),
    closeTime: closeTime ? formatTime(closeTime) : undefined,
    onlineDuration,
    exceptionInfo: truncateExceptionInfo(exceptionInfo),
  }
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined && value !== null && value !== '') payload[key] = value
  }
  // onlineDuration 允许为 0（严格比较下 0 不会被上面的空值规则丢掉）；
  // 未显式给值则整字段省略，交由后端按 SERVER 模式自行计算。
  return payload
}

/** 睡眠指定毫秒 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 客户端信息上报器：封装与 dsh-manager 后端的上报交互。
 *
 * 鉴权用 OIDC access_token（请求头 `Authorization: Bearer <access_token>`，由后端
 * OidcTokenVerifier 以 RS256 + JWKS 验签）；`apiKey` 只是请求体里的审计字段，
 * 不参与鉴权。token 由 `tokenProvider` 异步提供（OIDC 会话负责直登/刷新）；
 * 也可直接传入固定 `token`（便于联调与单测注入一个已签发的 access_token）。
 *
 * 纯 Node 实现，不依赖 Cordis，便于单元测试。
 */
export class ReportClient {
  /**
   * @param {object} options
   * @param {string} options.serverUrl 服务端地址（不含路径，如 http://localhost:8080）
   * @param {string} [options.token] 固定 Bearer（联调/单测注入已签发 access_token；生产走 tokenProvider）
   * @param {() => Promise<string|null>} [options.tokenProvider] 异步提供 access_token 的函数
   * @param {object} options.identity 会话身份（clientId/apiKey/userId/userName/department/tenantId/clientVersion/userIp）
   * @param {Date} options.loginTime 登录时间（会话唯一标识，会话期内不可变）
   * @param {object} [options.logger] 日志对象（缺省用 console）
   * @param {number} [options.requestTimeout=5000] 单次请求超时（毫秒）
   * @param {number} [options.maxAttempts=3] 单次上报的最大尝试次数（含首次）
   * @param {number} [options.retryBaseDelay=1000] 重试基础退避（毫秒，指数退避）
   */
  constructor({
    serverUrl,
    token,
    tokenProvider,
    identity = {},
    loginTime,
    logger = console,
    requestTimeout = 5000,
    maxAttempts = 3,
    retryBaseDelay = 1000,
  }) {
    // 容错：serverUrl 末尾斜杠会让路径拼成 //api/...
    this.serverUrl = typeof serverUrl === 'string' ? serverUrl.replace(/\/+$/, '') : serverUrl
    this.token = token
    this.tokenProvider = tokenProvider
    this.identity = identity
    this.loginTime = loginTime
    this.logger = logger
    this.requestTimeout = requestTimeout
    this.maxAttempts = Math.max(1, maxAttempts)
    this.retryBaseDelay = Math.max(0, retryBaseDelay)
    /** 后端确认会话已建立（LOGIN 成功或心跳补建成功） */
    this.sessionEstablished = false
  }

  /** 解析本次请求要带的 Bearer token：优先异步 provider，其次固定 token；取不到返回 null */
  async resolveToken() {
    if (this.tokenProvider) return this.tokenProvider()
    return this.token || null
  }

  /** 是否具备上报条件（serverUrl 与 token 来源均已配置） */
  get ready() {
    return Boolean(this.serverUrl && (this.token || this.tokenProvider))
  }

  /** 上报接口完整 URL */
  get endpoint() {
    return `${this.serverUrl}${REPORT_PATH}`
  }

  /**
   * 发送一次上报请求（单次尝试，不重试）。
   *
   * @param {'LOGIN'|'HEARTBEAT'|'CLOSE'} reportType 上报类型
   * @param {object} [extra] 类型特有字段（closeTime/onlineDuration/exceptionInfo 等）
   * @returns {Promise<{ ok: boolean, code?: number, retriable: boolean, message?: string }>}
   */
  async attempt(reportType, extra = {}) {
    const payload = buildReportPayload({
      reportType,
      ...this.identity,
      ...extra,
      loginTime: this.loginTime,
    })
    const token = await this.resolveToken()
    if (!token) {
      return { ok: false, retriable: false, message: '未获取到 OIDC access_token（未配置凭据或登录失败）' }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.requestTimeout)
    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          // 后端唯一鉴权方式：OIDC access_token（OidcTokenVerifier RS256/JWKS 验签）
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      if (!response.ok) {
        // 后端业务失败一律 HTTP 200，非 2xx 属网关/部署问题，值得重试
        return {
          ok: false,
          retriable: true,
          message: `HTTP ${response.status} ${response.statusText}`,
        }
      }
      const body = await response.json().catch(() => null)
      if (body === null) return { ok: false, retriable: true, message: '响应体不是合法 JSON' }
      if (body.code === ERROR_CODE.SUCCESS) return { ok: true, code: body.code, retriable: false }
      return {
        ok: false,
        code: body.code,
        // 参数错误与鉴权失败重试无意义（请求本身不合法）；会话不存在与服务端错误可恢复
        retriable: body.code === ERROR_CODE.INTERNAL_ERROR,
        message: `code=${body.code} message=${body.message}`,
      }
    } catch (error) {
      const reason = error.name === 'AbortError' ? `请求超时（${this.requestTimeout}ms）` : error.message
      return { ok: false, retriable: true, message: reason }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 发送一次上报，失败时按指数退避重试；并处理 40401（会话不存在）恢复。
   *
   * 恢复策略：HEARTBEAT/CLOSE 收到 40401 时，先补发一次 LOGIN 重建会话，再重试本次上报。
   * 后端默认开启 `tolerant-heartbeat-before-login`（心跳会自动补建），
   * 但该开关可关闭，此时客户端必须自行恢复，否则整段会话数据丢失。
   *
   * @param {'LOGIN'|'HEARTBEAT'|'CLOSE'} reportType 上报类型
   * @param {object} [extra] 类型特有字段
   * @returns {Promise<boolean>} 是否最终上报成功（code=0）
   */
  async send(reportType, extra = {}) {
    const result = await this.sendDetailed(reportType, extra)
    return result.ok
  }

  /**
   * 与 `send` 相同的重试与自愈流程，但带上失败原因，供事件通知使用。
   *
   * 单独开一个方法而不是改 `send` 的返回值：`send` 的布尔契约已被心跳、
   * 卸载与测试依赖，改动会波及所有调用点；而通知要展示「为什么失败」
   * （鉴权失败 / 参数非法 / 超时），光有 true/false 写不出有用的告警。
   *
   * @param {'LOGIN'|'HEARTBEAT'|'CLOSE'} reportType 上报类型
   * @param {object} [extra] 类型特有字段
   * @returns {Promise<{ ok: boolean, code?: number, message?: string, attempts: number }>}
   *   `ok=false` 时 `message` 一定给出可读原因（未配置、超时、业务码等）
   */
  async sendDetailed(reportType, extra = {}) {
    if (!this.ready) {
      const message = 'serverUrl/OIDC 凭据未配置，跳过上报'
      this.logger.warn?.(`[dsh-client-info] ${message}`)
      return { ok: false, message, attempts: 0 }
    }

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const result = await this.attempt(reportType, extra)
      if (result.ok) {
        if (reportType === 'LOGIN') this.sessionEstablished = true
        if (attempt > 1) {
          this.logger.info?.(`[dsh-client-info] ${reportType} 第 ${attempt} 次尝试成功`)
        }
        return { ok: true, code: result.code, attempts: attempt }
      }

      // 会话不存在：补建会话后重试当前上报
      if (result.code === ERROR_CODE.SESSION_NOT_FOUND && reportType !== 'LOGIN') {
        this.logger.warn?.(`[dsh-client-info] ${reportType} 会话不存在（40401），补发 LOGIN 重建会话`)
        const relogin = await this.attempt('LOGIN')
        if (relogin.ok) {
          this.sessionEstablished = true
          const retry = await this.attempt(reportType, extra)
          if (retry.ok) return { ok: true, code: retry.code, attempts: attempt }
          this.logger.warn?.(`[dsh-client-info] 重建会话后 ${reportType} 仍失败：${retry.message}`)
          return { ok: false, code: retry.code, message: retry.message, attempts: attempt }
        }
        this.logger.warn?.(`[dsh-client-info] 重建会话失败：${relogin.message}`)
        return { ok: false, code: relogin.code, message: relogin.message, attempts: attempt }
      }

      // 不可重试（40001 参数非法 / 40101 鉴权失败）：立即失败并给出可执行的提示
      if (!result.retriable) {
        this.logger.warn?.(`[dsh-client-info] ${reportType} 上报失败（不重试）：${result.message}`)
        if (result.code === ERROR_CODE.AUTH_FAILED) {
          this.logger.warn?.('[dsh-client-info] OIDC 鉴权失败：请检查 issuer/clientId/username/password 是否正确，或 access_token 是否过期且 refresh 失效')
        }
        if (result.code === ERROR_CODE.PARAM_INVALID) {
          this.logger.warn?.(
            '[dsh-client-info] 请检查 clientId 是否为合法 MAC、userIp 是否合法、clientVersion 是否非空',
          )
        }
        return { ok: false, code: result.code, message: result.message, attempts: attempt }
      }

      if (attempt < this.maxAttempts) {
        const delay = this.retryBaseDelay * 2 ** (attempt - 1)
        this.logger.warn?.(
          `[dsh-client-info] ${reportType} 上报失败（第 ${attempt}/${this.maxAttempts} 次）：${result.message}；${delay}ms 后重试`,
        )
        await sleep(delay)
      } else {
        this.logger.warn?.(
          `[dsh-client-info] ${reportType} 上报失败（已重试 ${this.maxAttempts} 次）：${result.message}`,
        )
      }
    }
    return { ok: false, message: `已重试 ${this.maxAttempts} 次仍失败`, attempts: this.maxAttempts }
  }
}
