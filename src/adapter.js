/**
 * 适配层：把统一的发送请求打到内网的邮件 / 消息接口。
 *
 * 这一层是唯一需要按内网实际接口改造的地方。上层（服务 API 与工具）
 * 只认统一请求形态：
 *
 *   { to: string[], subject?: string, body: string, format?: 'text'|'markdown'|'html' }
 *
 * 三种接入形态覆盖绝大多数内网场景：
 * - `http`   ：POST JSON 到自建的发送接口（最常见，自定义协议也走这条）
 * - `smtp`   ：标准 SMTP，用 nodemailer（内网 Exchange / Postfix 等）
 * - `webhook`：企微 / 钉钉 / 飞书群机器人（可以直接沿用开源实现，见 README）
 *
 * 改内网适配时只需要动 `request` 里那几行，不要动调用方。
 *
 * 另有一层**可选的内容签名**（`src/signature.js`）：开启后对**实际投递的内容**
 * 算 HMAC-SHA256 并随信发出，收件方可校验来源与完整性。签名必须在这一层做，
 * 因为只有这里知道最终发出去的是什么——HTML 降级、去标签、各平台报文差异
 * 都发生在上层之下，在入口层签的内容收件方根本复现不出来。
 *
 * @module
 */

import {
  SIGNATURE_HEADER,
  appendSignatureBlock,
  formatSignatureHeader,
  renderSignatureBlock,
  resolvePlacement,
  signContent,
  signatureNote,
} from './signature.js'

/** 默认请求超时（毫秒） */
const DEFAULT_TIMEOUT_MS = 15000

/**
 * 带超时的 fetch。
 *
 * 发送是不可逆的外部副作用，宁可超时失败也不要一直挂着——
 * 挂住会占着工具的并发位，还会让模型等一个永远不来的结果。
 */
async function request(url, init, { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  // 调用方的取消（用户中断工具）与自身超时合并：网络请求仍在飞，
  // 但结果已无人关心时应当立刻放手，不占着工具的并发位。
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(url, { ...init, signal: controller.signal })
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`接口返回 HTTP ${response.status}：${text.slice(0, 300)}`)
    }
    return text
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(signal?.aborted === true ? '调用已取消' : `请求超时（${timeoutMs}ms）`)
    }
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/** 取出配置里的非空字符串，空串一律视为未配置 */
function str(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * 归一化格式标记。
 *
 * 只认三种，其余（含模型乱传的值）一律回落 `text`——宁可发成可读的纯文本，
 * 也不要按一个没人认的字符串去猜。
 */
function formatOf(req) {
  const value = req?.format
  return value === 'html' || value === 'markdown' ? value : 'text'
}

/**
 * 去掉 HTML 标签，得到可读的纯文本备选。
 *
 * 只做最必要的处理：去标签、折叠空行、还原常见实体。不追求完整解析——
 * 它只是「目标不支持 HTML 时的兜底」，不是渲染器。
 */
function stripTags(html) {
  return String(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 取标题：优先 subject，否则用正文首行，都没有就给个占位。
 *
 * 钉钉与飞书的 markdown 消息要求 title 必填且不超过 64 字符，缺了会直接报错，
 * 所以这里必须兜住——模型经常只给 body 不给 subject。
 */
function titleOf(req) {
  const explicit = str(req?.subject)
  if (explicit !== undefined) return explicit.slice(0, 64)
  const firstLine = String(req?.body ?? '').split('\n')[0].trim()
  return firstLine.slice(0, 64) || '通知'
}

/** 正文：subject 已单独作为 title 时不再拼进正文，避免重复一行 */
function bodyOf(req, { withSubject }) {
  const body = String(req?.body ?? '')
  if (withSubject !== true) return body
  const subject = str(req?.subject)
  return subject === undefined ? body : `${subject}\n${body}`
}

/**
 * 检查平台回执里的业务错误码。
 *
 * 企微 / 钉钉 / 飞书都是 **HTTP 200 + JSON 里的 errcode / code 表示失败**，
 * 只看 HTTP 状态码会把失败当成功——而这类接口的失败往往意味着消息根本没发出去。
 *
 * 用解析而不是正则：码可能是负数，也可能带引号，正则容易漏。
 * 解析失败（有的平台返回纯文本 "success"）按成功处理，不误报。
 *
 * @param {string} text 响应体
 * @returns {string | undefined} 失败描述，成功时返回 undefined
 */
function businessError(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  for (const key of ['errcode', 'code', 'ErrCode', 'Code']) {
    const value = parsed[key]
    if (value === undefined || value === null) continue
    const code = Number(value)
    if (Number.isNaN(code) || code === 0) continue
    const reason = typeof parsed.errmsg === 'string' ? parsed.errmsg : parsed.msg
    return `${key}=${value}${typeof reason === 'string' ? ` ${reason}` : ''}`
  }
  return undefined
}

/**
 * 给需要加签的平台补 `timestamp` 与 `sign`。
 *
 * 钉钉与飞书的算法**并不一致**——这是最容易踩的坑（弄反会稳定报 19021）：
 * - 钉钉：HMAC 的 **key = secret**，**msg = `${timestamp}\n${secret}`**；
 * - 飞书：HMAC 的 **key = `${timestamp}\n${secret}`**，**msg = 空串**。
 *
 * 两者的时间戳单位也不同：飞书用**秒**、钉钉用**毫秒**。
 *
 * 用 `kind` 同时区分平台（算法形式不同）与时间戳单位，避免再混。
 * 飞书官方代码示例（Java）：`mac.init(new SecretKeySpec(stringToSign, "HmacSHA256"));`
 * `mac.doFinal(new byte[]{})` —— 即 key=stringToSign、msg=空串。
 *
 * @param {object} payload 原始报文
 * @param {string | undefined} secret 加签密钥，未配置则原样返回
 * @param {'feishu' | 'dingtalk'} kind 平台
 */
async function signPayload(payload, secret, kind) {
  if (secret === undefined) return payload
  const { createHmac } = await import('node:crypto')
  const now = Date.now()
  // 时间戳单位：飞书秒、钉钉毫秒
  const timestamp = kind === 'feishu' ? Math.floor(now / 1000) : now
  let sign
  if (kind === 'feishu') {
    // 飞书：key = `${timestamp}\n${secret}`，msg = 空串
    sign = createHmac('sha256', `${timestamp}\n${secret}`).digest('base64')
  } else {
    // 钉钉：key = secret，msg = `${timestamp}\n${secret}`
    sign = createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64')
  }
  return { ...payload, timestamp, sign }
}

/**
 * 通用 HTTP 适配器（邮件与消息共用）。
 *
 * 请求体是一个固定的信封：`{ to, subject, body, format }`。
 * 内网接口字段命名不同的话，改这里做一次映射即可。
 */
function createHttpAdapter(options = {}, signatureOptions = {}) {
  const url = str(options.url)
  const method = str(options.method) ?? 'POST'
  const token = str(options.token)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return {
    kind: 'http',
    /** 目标由 `to` 决定，必须过白名单 */
    usesRecipients: true,
    /**
     * @param {{ to: string[], subject?: string, body: string, format?: string }} req
     * @returns {Promise<{ ok: true, detail?: string }>}
     */
    async send(req, options = {}) {
      if (url === undefined) throw new Error('未配置接口地址（url）')
      const headers = { 'Content-Type': 'application/json' }
      // 凭据只从配置读，不进请求体以外的任何地方，也不写日志
      if (token !== undefined) headers.Authorization = `Bearer ${token}`

      // 内网接口原样收到统一信封，签名材料就是信封里的 to/subject/body——
      // 对端看到的与这里签的完全一致，校验时无需复现任何转换。
      const signature = await signContent(
        { to: req.to, subject: req.subject, body: req.body },
        signatureOptions,
      )
      const envelope = { to: req.to, subject: req.subject, body: req.body, format: req.format }
      if (signature !== undefined) {
        const place = resolvePlacement(signatureOptions)
        if (place.header) headers[SIGNATURE_HEADER] = formatSignatureHeader(signature)
        if (place.body) envelope.signature = signature
      }

      const text = await request(
        url,
        { method, headers, body: JSON.stringify(envelope) },
        { timeoutMs, signal: options.signal },
      )
      // format 原样透传，实际支持哪些由内网接口决定
      return {
        ok: true,
        detail: text.slice(0, 500),
        format: formatOf(req),
        signed: signature !== undefined,
      }
    },
    /**
     * 只检查配置完整性，**不发请求**——对 HTTP 接口而言，试探性请求就是真的发消息了。
     */
    async verify() {
      if (url === undefined) return { ok: false, detail: '未配置接口地址（url）' }
      return {
        ok: true,
        detail:
          `已配置 ${method} ${url}；凭据${token === undefined ? '未' : '已'}设置；` +
          `${signatureNote(signatureOptions)}（未实际发请求）`,
      }
    },
  }
}

/**
 * 常见 SMTP 服务商预设。
 *
 * 只提供**连接参数**的默认值，任何显式配置一律覆盖预设；凭据永远由使用者自己填，
 * 预设不碰。加预设而不是让人照抄 host/port，是因为这几个值抄错一个就连不上，
 * 而报错信息（ETIMEDOUT / ECONNREFUSED）完全指不出错在哪。
 *
 * `fromMustMatchUser`：这类服务商会拒绝发件人与认证账号不一致的邮件
 * （网易返回 553，QQ 类似）。与其让用户在 SMTP 错误码里猜，不如在这里挡住。
 */
const SMTP_PRESETS = {
  'netease-163': {
    host: 'smtp.163.com',
    port: 465,
    secure: true,
    fromMustMatchUser: true,
    hint: '网易系（@163.com / @126.com / @yeah.net / @188.com）共用此服务器；' +
      'pass 必须填邮箱【设置 → POP3/SMTP/IMAP】里生成的 16 位「客户端授权码」，不是登录密码',
  },
  qq: {
    host: 'smtp.qq.com',
    port: 465,
    secure: true,
    fromMustMatchUser: true,
    hint: 'pass 填 QQ 邮箱【设置 → 账户】里生成的授权码',
  },
  gmail: {
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    fromMustMatchUser: true,
    hint: 'pass 填 Google 账户的 App Password（需先开启两步验证）',
  },
  custom: {},
}

/**
 * 解析 SMTP 连接参数（**纯函数**，不 import nodemailer）。
 *
 * 单独拆出来有两个原因：一是预设解析本身可以在没装 nodemailer 的环境里
 * 被测试与自检；二是把「配置错」和「连不上」分开——前者立刻报错，
 * 后者要等到真正投递时才可能知道。
 *
 * @param {object} options `mail.smtp` 配置段
 * @returns {{ presetName: string, hint?: string, host: string, port: number,
 *   secure: boolean, user?: string, pass?: string, sender?: string,
 *   fromMustMatchUser: boolean, endpoint: string }}
 * @throws 预设名不存在、未配置 host、发件人与认证账号不一致
 */

/**
 * 把 nodemailer / SMTP 服务端抛出的错误翻译成可读提示。
 *
 * 网易 163 的几个错误码尤其反直觉，单看码根本猜不到原因，而且「凭据有效」
 * （verify 能过）不代表「能发信」——服务端常在真正投递时才以 553 拒绝。
 * 在这里把「码 → 人话 + 排查动作」一次性写死，省得每次遇到都重新分析：
 * - 553 Local user only：认证账号被限制为「仅可发往本地用户 / 仅限站内」，
 *       通常是新账号风控、授权码虽能登录但发信范围被限、或发件人与认证账号不一致。
 * - 554：内容 / 行为被反垃圾拦截。
 * - 535：认证失败（授权码错或已失效）。
 *
 * @param {unknown} error 原错误
 * @param {{ user?: string, endpoint?: string }} [opts] 解析出的连接信息，用于提示
 * @returns {Error} 附排查建议的错误
 */
function enhanceSmtpError(error, opts = {}) {
  const raw = error instanceof Error ? error.message : String(error)
  if (/553/i.test(raw)) {
    const who = opts.user ?? '（未配置）'
    return new Error(
      `${raw}\n` +
        `  → 网易返回 553（仅限站内投递 / 发信权限受限）。请依次排查：\n` +
        `    1) 登录发件账号 ${who} → 设置 → POP3/SMTP/IMAP，确认 SMTP 已开启，并重新生成一次授权码；\n` +
        `    2) 老授权码在改密码或长期未用后会失效：能认证却限制发信，重新生成可解；\n` +
        `    3) 新账号 / 异常登录可能触发风控，被限为「仅可发给自己」，先发给自己验证，稍后或换网络重试；\n` +
        `    4) 本插件已强制 MAIL FROM = 认证账号，故非 from/user 不一致所致，问题在账号权限。`,
    )
  }
  if (/554/.test(raw)) {
    return new Error(`${raw}\n  → 网易返回 554（被反垃圾策略拦截）：检查主题 / 正文是否含敏感词，或先发给自己做最小验证。`)
  }
  if (/535/.test(raw)) {
    return new Error(`${raw}\n  → 网易返回 535（认证失败）：授权码错误或已失效，去邮箱重新生成 16 位客户端授权码。`)
  }
  // 握手阶段就断连：几乎都是「端口与 secure 不匹配」——用明文连 465（隐式 TLS）
  // 时服务端不回任何 SMTP 码，直接关连接，nodemailer 只能报 socket 关闭。
  if (/unexpected socket close|ESOCKET|EPROTO|wrong version number/i.test(raw)) {
    return new Error(
      `${raw}\n` +
        `  → 连接在 SMTP 握手前就被关闭（当前 ${opts.endpoint ?? '未知端点'}）。通常是端口与加密方式不匹配：\n` +
        `    · 465 端口是隐式 TLS，必须 secure = true（面板「加密方式」选 auto 或 on）；\n` +
        `    · 587 / 25 端口用 STARTTLS，必须 secure = false（选 off）；\n` +
        `    也可能是本机网络 / 防火墙 / 代理拦截了出站 SMTP，可先 telnet 该端口确认。`,
    )
  }
  return error instanceof Error ? error : new Error(raw)
}

export function resolveSmtpOptions(options = {}) {
  const presetName = str(options.preset) ?? 'custom'
  const preset = SMTP_PRESETS[presetName]
  if (preset === undefined) {
    throw new Error(
      `不支持的 SMTP 预设「${presetName}」，可用：${Object.keys(SMTP_PRESETS).join(' / ')}`,
    )
  }
  // 显式配置优先于预设：预设只是省去抄参数的麻烦，不该压过人手写的地址
  const host = str(options.host) ?? preset.host
  const port = Number(options.port ?? preset.port ?? 465)
  const secure = options.secure ?? preset.secure ?? true
  // 465 是隐式 TLS 端口：明文连上去，服务端在握手前直接关连接，nodemailer 只报
  // 「Unexpected socket close」，看不出是配置错。在构造阶段就说清楚。
  if (port === 465 && secure === false) {
    throw new Error(
      '端口 465 是隐式 TLS 端口，必须 secure = true：' +
        '把 mail.smtp.secure 改成 true（或删除该项回落预设），' +
        '若确实要用 STARTTLS 明文握手请把 port 改成 587',
    )
  }
  const user = str(options.user)
  const pass = str(options.pass)
  const from = str(options.from)
  if (host === undefined) {
    throw new Error(
      `SMTP 未配置 host${presetName === 'custom' ? '（可改用 preset 预设省去这一步）' : ''}`,
    )
  }
  const fromMustMatchUser = preset.fromMustMatchUser === true
  // 网易要求认证账号即发件人，user 缺失连 auth 都凑不齐。与其发到一半被服务端
  // 用 553 拒掉、还让人误以为是收件人问题，不如在构造阶段就拦住。
  if (fromMustMatchUser && user === undefined) {
    throw new Error(
      '发件账号未配置：网易要求认证账号即发件人，请设置 mail.smtp.user（或注入 NOTIFIER_MAIL_USER）',
    )
  }
  // from 未配时回落认证账号：163 要求 MAIL FROM 与认证账号一致，代码已强制这一点，
  // 所以「from ≠ user」在 sender 层面不会发生，下面的不一致检查只是兜用户手填错的 from。
  const sender = from ?? user
  // 网易 / QQ / Gmail 都拒绝发件人与认证账号不一致的邮件（网易回 553）。
  // 与其让用户在 SMTP 错误码里猜，不如在构造阶段就挡住。
  if (fromMustMatchUser && sender !== undefined && sender !== user) {
    throw new Error(
      `发件人必须与认证账号一致（${sender} ≠ ${user}）：该服务商会直接拒收，请改 from 或留空`,
    )
  }
  return {
    presetName,
    hint: preset.hint,
    host,
    port,
    secure,
    user,
    pass,
    sender,
    fromMustMatchUser,
    endpoint: `${host}:${port}${secure ? ' (SSL)' : ''}`,
  }
}

/**
 * SMTP 适配器（邮件）。
 *
 * nodemailer 是可选依赖，且**连 transporter 都是懒建的**：只有真正发信或自检
 * 时才 import 并连接。这样纯 HTTP / webhook 的部署完全不受它影响，
 * 配了 smtp 却没走这条通道也不会白占一条长连接。
 *
 * 参数是同步解析的（见 `resolveSmtpOptions`），所以 `endpoint` 之类诊断信息
 * 在没装 nodemailer 时也能读到。
 */
/**
 * 构造投递给 nodemailer 的信件对象（**纯函数，不连服务器**）。
 *
 * 单独拆出来是为了能测：SMTP 走裸 socket，`fetch` 打桩拦不住，
 * 带签名与否、签名落在头还是正文这类逻辑只能靠这个函数在离线环境验证。
 *
 * 签名覆盖**纯文本正本**：HTML 邮件的 text 备选由 html 经 `stripTags` 得到，
 * 收件方按同一规则可复现，所以两种视图验的是同一份材料。
 *
 * @param {object} args
 * @param {string} args.from 发件人
 * @param {string[]} args.to 收件人
 * @param {string} args.subject 主题（已兜底，不会是空串）
 * @param {string} args.body 原始正文
 * @param {'text' | 'markdown' | 'html'} args.format 生效格式
 * @param {object} [args.signature] 签名对象，未签名时省略
 * @param {'both' | 'header' | 'body'} [args.placement] 签名落位
 */
export function buildSmtpMessage({ from, to, subject, body, format, signature, placement }) {
  const place = resolvePlacement({ placement })
  const message = { from, to: to.join(','), subject }
  if (signature !== undefined && place.header) {
    message.headers = { [SIGNATURE_HEADER]: formatSignatureHeader(signature) }
  }
  const withBlock = signature !== undefined && place.body
  // markdown 不转 HTML——那需要额外的 markdown 依赖。邮件端按纯文本发出去
  // 是可读的（用户看到的是带 # 号的源码）。要渲染的话在这里接 marked /
  // markdown-it 即可，不必动上层。
  const plain = format === 'html' ? stripTags(body) : body
  if (format === 'html') {
    // HTML 邮件一定要带纯文本备选：只有 html 没有 text 的信在部分客户端里
    // 直接进垃圾箱，纯文本客户端则一片空白。
    message.html = withBlock ? appendSignatureBlock(body, signature, 'html') : body
    message.text = withBlock ? appendSignatureBlock(plain, signature, 'text') : plain
  } else {
    message.text = withBlock ? appendSignatureBlock(plain, signature, 'text') : plain
  }
  return message
}

function createSmtpAdapter(options = {}, signatureOptions = {}) {
  const opts = resolveSmtpOptions(options)
  let transporter

  async function transport() {
    if (transporter !== undefined) return transporter
    let nodemailer
    try {
      nodemailer = (await import('nodemailer')).default
    } catch {
      throw new Error(`使用 smtp 通道需要安装依赖：npm install nodemailer（端点 ${opts.endpoint}）`)
    }
    transporter = nodemailer.createTransport({
      host: opts.host,
      port: opts.port,
      secure: opts.secure,
      auth: opts.user === undefined ? undefined : { user: opts.user, pass: opts.pass },
    })
    return transporter
  }

  return {
    kind: 'smtp',
    /** 目标由 `to` 决定，必须过白名单 */
    usesRecipients: true,
    /** 供诊断：实际连的是哪个服务器 */
    endpoint: opts.endpoint,
    /** 预设自带的取凭据提示，自检时一并带出来 */
    hint: opts.hint,
    /** 连通性自检，不发信。验证配置时先用这个，别一上来就发真邮件 */
    async verify() {
      await (await transport()).verify()
      return {
        ok: true,
        detail: `${opts.endpoint} 连接正常，凭据有效；${signatureNote(signatureOptions)}（注：自检只验凭据，不保证发信权限，实际发送仍可能被服务端以 553 等拒绝）`,
      }
    },
    // nodemailer 不接受 AbortSignal，调用方取消后这里仍会跑完一次投递。
    // 可接受：SMTP 有自己的 socket 超时，且中断时进程通常正在退出。
    async send(req) {
      const format = formatOf(req)
      const body = String(req.body ?? '')
      const subject = str(req.subject) ?? '(无主题)'
      // 签名必须在附加签名块之前算：被签的是**不含签名块**的纯文本正本，
      // 否则就成了「给含签名的文本签名」，收件方怎么算都对不上。
      const plain = format === 'html' ? stripTags(body) : body
      const signature = await signContent(
        { to: req.to, subject, body: plain },
        signatureOptions,
      )
      const message = buildSmtpMessage({
        from: opts.sender,
        to: req.to,
        subject,
        body,
        format,
        signature,
        placement: signatureOptions.placement,
      })
      let info
      try {
        info = await (await transport()).sendMail(message)
      } catch (error) {
        // 网易的错误码反直觉（553 指账号发信权限而非收件人），翻译成人话并附排查动作
        throw enhanceSmtpError(error, opts)
      }
      return { ok: true, detail: info.messageId, format, signed: signature !== undefined }
    },
    async dispose() {
      transporter?.close?.()
      transporter = undefined
    },
  }
}

/**
 * 各平台 webhook 的请求体构造。钉钉与飞书需要加签，故为异步。
 *
 * 返回 `{ payload, format, downgraded }`：
 * - `format` 是**实际生效**的格式。不是每个平台都认每种格式，
 *   不支持的一律降级，并在 `downgraded` 里标记；
 * - 降级只改呈现方式，不改内容语义，且会在 detail 里说出来——
 *   发送不可逆，静默换格式比报错更糟。
 */
const WEBHOOK_BUILDERS = {
  // 企微群机器人：支持 text / markdown；没有独立 title 字段，subject 拼进正文。
  // 企微 webhook 无加签机制（只有关键词与 IP 段限制）。
  wecom: (req) => {
    const requested = formatOf(req)
    const raw = bodyOf(req, { withSubject: true })
    if (requested === 'markdown') {
      return { payload: { msgtype: 'markdown', markdown: { content: raw } }, format: 'markdown' }
    }
    const downgraded = requested === 'html'
    const content = downgraded ? stripTags(raw) : raw
    return { payload: { msgtype: 'text', text: { content } }, format: 'text', downgraded }
  },

  // 钉钉：markdown 消息的 title 必填；支持加签（secret 以 SEC 开头），时间戳用毫秒
  dingtalk: async (req, secret) => {
    const requested = formatOf(req)
    if (requested === 'markdown') {
      return {
        payload: await signPayload(
          {
            msgtype: 'markdown',
            markdown: { title: titleOf(req), text: bodyOf(req, { withSubject: false }) },
          },
          secret,
          'dingtalk',
        ),
        format: 'markdown',
      }
    }
    const raw = bodyOf(req, { withSubject: true })
    const downgraded = requested === 'html'
    const content = downgraded ? stripTags(raw) : raw
    return {
      payload: await signPayload({ msgtype: 'text', text: { content } }, secret, 'dingtalk'),
      format: 'text',
      downgraded,
    }
  },

  // 飞书自定义机器人。
  //
  // **没有 markdown 消息类型**——飞书 webhook 只接受 text / post / image /
  // share_chat / interactive 五种，照抄钉钉的 `msg_type: 'markdown'` 会被直接拒绝。
  // 要渲染 markdown 只能走 interactive 卡片，正文用 `lark_md` 标签。
  feishu: async (req, secret) => {
    const requested = formatOf(req)
    if (requested === 'markdown') {
      return {
        payload: await signPayload(
          {
            msg_type: 'interactive',
            card: {
              config: { wide_screen_mode: true },
              header: {
                title: { tag: 'plain_text', content: titleOf(req) },
              },
              elements: [
                { tag: 'div', text: { tag: 'lark_md', content: bodyOf(req, { withSubject: false }) } },
              ],
            },
          },
          secret,
          'feishu',
        ),
        format: 'markdown',
      }
    }
    const raw = bodyOf(req, { withSubject: true })
    const downgraded = requested === 'html'
    const text = downgraded ? stripTags(raw) : raw
    return {
      // 加签的 timestamp 用秒（飞书），与钉钉的毫秒区分开
      payload: await signPayload({ msg_type: 'text', content: { text } }, secret, 'feishu'),
      format: 'text',
      downgraded,
    }
  },
}

/**
 * 构造某平台的 webhook 报文（**不发请求**）。
 *
 * 单独暴露是为了能在 dry-run 下看见「实际要发什么」：webhook 通道没法靠
 * 试探性请求自检（发就是真发了），而群里显示不对时最有效的排障方式就是
 * 看一眼报文。控制台脚本与测试都用它。
 *
 * @param {string} platform 平台名
 * @param {object} req 统一请求
 * @param {string} [secret] 加签密钥
 * @returns {Promise<{ payload: object, format: string, downgraded?: boolean }>}
 */
export async function buildWebhookPayload(platform, req, secret) {
  const name = str(platform) ?? 'wecom'
  const build = WEBHOOK_BUILDERS[name]
  if (build === undefined) {
    throw new Error(`不支持的平台「${name}」，可用：${Object.keys(WEBHOOK_BUILDERS).join(' / ')}`)
  }
  return build(req, str(secret))
}

/**
 * 从 webhook 报文里取出**实际送达的正文**与**独立标题**。
 *
 * 各平台字段位置不同（企微的正文在 `markdown.content`、钉钉在 `markdown.text`、
 * 飞书卡片在 `card.elements[0].text.content`），签名必须覆盖收件方真正看到的
 * 那串字符，否则验的时候对不上。企微与纯文本消息没有独立标题
 * （subject 已并入正文首行），故 `subject` 记为空串——校验方传空串即可。
 *
 * @param {object} payload `buildWebhookPayload` 的产物
 * @returns {{ subject: string, content: string }}
 */
export function webhookMaterial(payload) {
  if (payload.markdown?.content !== undefined) {
    return { subject: '', content: payload.markdown.content }
  }
  if (payload.markdown?.text !== undefined) {
    return { subject: payload.markdown.title ?? '', content: payload.markdown.text }
  }
  if (payload.text?.content !== undefined) return { subject: '', content: payload.text.content }
  if (payload.content?.text !== undefined) return { subject: '', content: payload.content.text }
  const card = payload.card?.elements?.[0]?.text?.content
  if (card !== undefined) {
    return { subject: payload.card?.header?.title?.content ?? '', content: card }
  }
  return { subject: '', content: '' }
}

/**
 * 把签名块追加到报文里实际承载正文的那个位置。
 *
 * webhook 没有自定义头可用（能发的字段都是平台定死的），所以签名只能
 * 落在正文里——这也是正文签名块存在的理由之一。
 *
 * @param {object} payload 原报文，就地修改后返回
 * @param {string} block 签名块
 */
export function appendWebhookSignature(payload, block) {
  const sep = '\n\n'
  if (payload.markdown?.content !== undefined) {
    payload.markdown.content += sep + block
    return payload
  }
  if (payload.markdown?.text !== undefined) {
    payload.markdown.text += sep + block
    return payload
  }
  if (payload.text?.content !== undefined) {
    payload.text.content += sep + block
    return payload
  }
  if (payload.content?.text !== undefined) {
    payload.content.text += sep + block
    return payload
  }
  if (payload.card?.elements?.[0]?.text?.content !== undefined) {
    payload.card.elements[0].text.content += sep + block
    return payload
  }
  return payload
}

/**
 * 群机器人 webhook 适配器（消息）。
 *
 * webhook 地址本身即凭据，所以不校验收件人——`to` 在这里无意义，
 * 目标由创建机器人时绑定的群决定。
 */
function createWebhookAdapter(options = {}, signatureOptions = {}) {
  const url = str(options.url)
  const platform = str(options.platform) ?? 'wecom'
  const secret = str(options.secret)
  return {
    kind: `webhook:${platform}`,
    /**
     * 群机器人的目标由**创建机器人时绑定的群**决定，传什么 `to` 都一样，
     * 模型无法改写。所以对它做收件人白名单校验只是平添摩擦（得先往
     * `allowedTargets` 里塞一个占位符），没有任何安全收益——故标记为不使用 `to`。
     */
    usesRecipients: false,
    async send(req, options = {}) {
      if (url === undefined) throw new Error('未配置 webhook 地址（url）')
      const { payload, format, downgraded } = await buildWebhookPayload(platform, req, secret)
      // 收件方看到的是**平台报文里的正文**，不是 req.body——中间可能拼了 subject、
      // 可能去了 HTML 标签。所以签的是报文里的那份字符串，不是原始请求。
      const { subject, content } = webhookMaterial(payload)
      // 群机器人的目标由创建时绑定的群决定，`to` 不参与投递，故不进签名材料
      const signature = await signContent({ to: [], subject, body: content }, signatureOptions)
      const signed = signature !== undefined
      const finalPayload = signed
        ? appendWebhookSignature(payload, renderSignatureBlock(signature))
        : payload
      const text = await request(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(finalPayload),
        },
        { signal: options.signal },
      )
      const failure = businessError(text)
      if (failure !== undefined) throw new Error(`平台返回业务错误：${failure}`)
      // 降级必须说出来：发送不可逆，收件方看到的内容与请求不一致却不告知，
      // 比直接失败更糟
      const note = downgraded === true ? `${platform} 不支持 HTML，已按纯文本发送。` : ''
      return { ok: true, detail: `${note}${text.slice(0, 300)}`, format, signed }
    },
    /** 同 HTTP 通道：只查配置，真发就等于把消息发出去了 */
    async verify() {
      if (url === undefined) return { ok: false, detail: '未配置 webhook 地址（url）' }
      if (WEBHOOK_BUILDERS[platform] === undefined) {
        return {
          ok: false,
          detail: `不支持的平台「${platform}」，可用：${Object.keys(WEBHOOK_BUILDERS).join(' / ')}`,
        }
      }
      return {
        ok: true,
        detail:
          `平台 ${platform}；平台加签${secret === undefined ? '未' : '已'}配置；` +
          `${signatureNote(signatureOptions)}（未实际发请求）`,
      }
    },
  }
}

/**
 * 把一类发送能力（邮件或消息）组装成**多通道**。
 *
 * 为什么不是「配一个用一个」：内网往往不止一条路——邮件既有 SMTP 也可能有
 * 封装过的 HTTP 网关，消息既有群机器人也有自建接口。部署时二选一意味着换通道
 * 要改配置重启；做成多通道则两套都能配着，默认走 `mode` 指定的那条，
 * 发送时可以用 `{ via: '...' }` 临时换道。
 *
 * 通道**懒构建**：只有真正用到时才创建。SMTP 通道会建立长连接，配了不用
 * 不该白占着；缺依赖（没装 nodemailer）也只在该通道被调用时才报错，
 * 不会连累另一条通道。
 *
 * @param {object} section 配置中的 `mail` 或 `im` 段
 * @param {Record<string, (section: object) => Promise<object> | object>} factories 通道名 → 构造器
 * @param {string} label 用于报错信息的类别名
 * @returns {{ default: string, channels: string[], send: Function, dispose: Function }}
 */
function createChannel(section, factories, label) {
  const cache = new Map()
  const names = Object.keys(factories)
  /** 默认通道：配置里指定的 mode；没指定就用第一个 */
  const defaultVia = names.includes(section?.mode) ? section.mode : names[0]

  async function resolve(via) {
    if (cache.has(via)) return cache.get(via)
    const factory = factories[via]
    if (factory === undefined) {
      throw new Error(`${label} 不支持的通道「${via}」，可用：${names.join(' / ')}`)
    }
    const adapter = await factory(section ?? {})
    cache.set(via, adapter)
    return adapter
  }

  return {
    /** 默认通道名，供诊断与界面展示 */
    default: defaultVia,
    /** 该类支持的全部通道名 */
    channels: names,
    /**
     * 发送一次。
     * @param {object} req 统一请求
     * @param {{ via?: string, signal?: AbortSignal }} [options]
     *   `via` 省略时用默认通道
     */
    async send(req, options = {}) {
      const adapter = await resolve(options.via ?? defaultVia)
      return adapter.send(req, options)
    },
    /**
     * 连通性自检，**不发任何消息**。
     *
     * 各通道的能力不同：SMTP 会真的连一次服务器并验证凭据；HTTP 与 webhook
     * 只能检查配置是否完整（真发请求就等于发消息了，那是不可逆的）。
     *
     * **不抛异常**——通道建不起来（未知预设、缺依赖、缺地址）一律以
     * `{ ok: false, detail }` 返回，调用方据此决定是否放行发送。
     *
     * @param {{ via?: string }} [options]
     * @returns {Promise<{ ok: boolean, detail: string }>}
     */
    async verify(options = {}) {
      const via = options.via ?? defaultVia
      try {
        // 构建与自检一起兜住：配置错（未知预设、缺依赖、缺地址）和连不通
        // 在调用方眼里是同一件事——「这条通道现在发不出去」。
        const adapter = await resolve(via)
        if (typeof adapter.verify !== 'function') {
          return { ok: false, detail: `「${via}」通道不支持连通性自检` }
        }
        return await adapter.verify()
      } catch (error) {
        // 自检是诊断动作，一律以 `{ ok: false }` 返回，不抛出去把调用方打崩——
        // 调用方拿到 ok:false 已经足以决定不发送。
        return { ok: false, detail: error instanceof Error ? error.message : String(error) }
      }
    },
    /**
     * 该通道的目标是否由 `to` 决定（`webhook` 为 false，见其注释）。
     *
     * 上层据此决定要不要过收件人白名单——对目标固定的通道做校验是无效功。
     * 建不起来的通道按 `true` 处理：宁可多校验一次，也不放过一次。
     *
     * @param {string} [via] 省略时用默认通道
     * @returns {Promise<boolean>}
     */
    async usesRecipients(via = defaultVia) {
      try {
        const adapter = await resolve(via)
        return adapter.usesRecipients !== false
      } catch {
        return true
      }
    },
    /** 释放已构建的全部通道（换配置重建时调用） */
    async dispose() {
      for (const adapter of cache.values()) {
        if (typeof adapter.dispose === 'function') await adapter.dispose()
      }
      cache.clear()
    },
  }
}

/**
 * 按配置构建邮件与消息两类能力。
 *
 * 每类都同时支持全部形态，运行时按 `mode`（默认）或 `via`（本次）选择：
 * - 邮件：`http`（自建接口）/ `smtp`（SMTP 服务器）
 * - 消息：`http`（自建接口）/ `webhook`（企微 / 钉钉 / 飞书群机器人）
 *
 * @param {object} config 插件配置（`{ mail, im }`）
 * @returns {Promise<{ mail: object, im: object }>} 各自是带 `send` / `dispose` 的通道组
 */
export async function createAdapters(config = {}) {
  const mail = config.mail ?? {}
  const im = config.im ?? {}
  // 签名是**全局**的一段配置，不按通道分开：它证明的是「这条内容来自本系统」，
  // 与走哪条路出去无关。分开配只会带来两把密钥要同步的麻烦。
  const signature = config.signature ?? {}
  return {
    mail: createChannel(
      mail,
      {
        http: (section) => createHttpAdapter(section.http ?? {}, signature),
        smtp: (section) => createSmtpAdapter(section.smtp ?? {}, signature),
      },
      '邮件',
    ),
    im: createChannel(
      im,
      {
        http: (section) => createHttpAdapter(section.http ?? {}, signature),
        webhook: (section) => createWebhookAdapter(section.webhook ?? {}, signature),
      },
      '消息',
    ),
  }
}
