/**
 * 出站内容签名（**可选**能力）。
 *
 * 解决什么问题：邮件与群消息的收件方无法判断「这封信是不是真的来自本系统」
 * 「内容有没有在途中被改过」。发送前用 HMAC-SHA256 对**实际投递的内容**算一个
 * 签名随信发出，收件方拿同一把密钥按同样规则重算即可验证。
 *
 * 它是**签名，不是加密**：内容仍然明文可读。它证明的是来源与完整性，
 * 不提供任何机密性——别拿它发口令。
 *
 * 为什么默认关闭：收件方必须先持有同一把密钥并有校验程序，否则签名只是
 * 一段没人看的噪声，还占正文。开启前先确认对端准备好了。
 *
 * @module
 */

/** 签名版本。破坏性变更时递增，校验方据此拒绝自己看不懂的版本 */
export const SIGNATURE_VERSION = 1

export const SIGNATURE_ALG = 'HMAC-SHA256'

/** 签名写入邮件头 / HTTP 头时用的头名 */
export const SIGNATURE_HEADER = 'X-Notifier-Signature'

const BLOCK_BEGIN = '-----BEGIN NOTIFIER SIGNATURE-----'
const BLOCK_END = '-----END NOTIFIER SIGNATURE-----'

const DEFAULT_KEY_ID = 'default'

/**
 * 允许的时间偏差（秒）。
 *
 * 校验方的时钟略慢于签名方时，签名会显得「来自未来」——完全禁止未来的签名
 * 会让时钟不同步的正常环境全部误判，故给一点正向宽容；反向（过旧）由
 * `maxAgeSec` 控制，不放宽。
 */
const CLOCK_SKEW_SEC = 60

/** 取配置里的非空字符串，空串一律视为未配置 */
function str(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** 收件人列表归一化成单个字符串，顺序保持不变（顺序本身也是被签的内容） */
function normalizeTo(to) {
  const list = Array.isArray(to) ? to : [to]
  return list.filter((item) => item !== undefined && item !== null).join(',')
}

/**
 * 当前 Unix 秒。
 *
 * `nowSec` 让调用方固定时间：时效窗口（maxAgeSec）的行为只有在能控制
 * 「现在」时才测得出来——手动改签名里的 ts 会同时让签名本身失效，
 * 验出来的是「签名不匹配」而不是「过期」。
 *
 * @param {object} options
 */
function nowSeconds(options) {
  const value = Number(options.nowSec)
  return Number.isFinite(value) ? Math.floor(value) : Math.floor(Date.now() / 1000)
}

/**
 * 规范化待签材料。
 *
 * **用 JSON 而不是换行拼接**：正文几乎必然含换行，用换行拼字段的话，
 * 「主题结尾挪一点到正文开头」与「主题更长、正文更短」会得到同一份材料——
 * 那是可以被利用的挪位攻击。JSON 把换行转义掉，字段边界不存在歧义。
 *
 * 版本号进材料：防止攻击者把 v2 的签名降级成 v1 来验。
 */
function canonical({ timestamp, keyId, to, subject, body }) {
  return JSON.stringify([
    SIGNATURE_VERSION,
    String(timestamp),
    keyId,
    normalizeTo(to),
    String(subject ?? ''),
    String(body ?? ''),
  ])
}

/**
 * 给「实际要投递的内容」签名。
 *
 * 未启用或缺密钥时返回 `undefined`，调用方据此跳过签名——宁可发一封没签名的信，
 * 也不要发一个算不出来的空签名让人误以为验过了。
 *
 * @param {{ to: string[], subject?: string, body: string }} content
 * @param {{ enabled?: boolean, secret?: string, keyId?: string, nowSec?: number }} options
 * @returns {Promise<{ v: number, alg: string, kid: string, ts: number, sig: string } | undefined>}
 */
export async function signContent(content, options = {}) {
  if (options.enabled !== true) return undefined
  const secret = str(options.secret)
  if (secret === undefined) return undefined

  const { createHmac } = await import('node:crypto')
  const timestamp = nowSeconds(options)
  const keyId = str(options.keyId) ?? DEFAULT_KEY_ID
  const sig = createHmac('sha256', secret)
    .update(
      canonical({
        timestamp,
        keyId,
        to: content.to,
        subject: content.subject,
        body: content.body,
      }),
    )
    .digest('base64')
  return { v: SIGNATURE_VERSION, alg: SIGNATURE_ALG, kid: keyId, ts: timestamp, sig }
}

/**
 * 校验签名。
 *
 * 一律返回 `{ ok, reason }` 而不是抛异常——校验的结论本身就是结果，
 * 「验不过」和「参数不合法」对调用方来说只是 reason 不同。
 *
 * @param {{ to: string[], subject?: string, body: string }} content 收到的内容
 * @param {object | undefined} signature 签名对象
 * @param {{ enabled?: boolean, secret?: string, maxAgeSec?: number, nowSec?: number }} options
 *   `nowSec` 固定「现在」，用于测试与回放校验
 * @returns {Promise<{ ok: boolean, reason: string }>}
 */
export async function verifyContent(content, signature, options = {}) {
  if (options.enabled !== true) {
    return { ok: false, reason: '未启用签名（signature.enabled=false）' }
  }
  const secret = str(options.secret)
  if (secret === undefined) return { ok: false, reason: '未配置签名密钥（signature.secret）' }
  if (signature === undefined || signature === null) {
    return { ok: false, reason: '内容未携带签名' }
  }
  if (Number(signature.v) !== SIGNATURE_VERSION) {
    return { ok: false, reason: `不支持的签名版本 ${signature.v}` }
  }
  if (signature.alg !== SIGNATURE_ALG) {
    return { ok: false, reason: `不支持的签名算法 ${signature.alg}` }
  }

  const age = nowSeconds(options) - Number(signature.ts)
  const maxAge = Number(options.maxAgeSec ?? 0)
  if (Number.isFinite(maxAge) && maxAge > 0) {
    if (!Number.isFinite(age)) return { ok: false, reason: '签名时间戳无法解析' }
    if (age > maxAge || age < -CLOCK_SKEW_SEC) {
      return { ok: false, reason: `签名已过有效期（偏差 ${age}s，允许 ${maxAge}s）` }
    }
  }

  const { createHmac, timingSafeEqual } = await import('node:crypto')
  const expected = createHmac('sha256', secret)
    .update(
      canonical({
        timestamp: signature.ts,
        keyId: str(signature.kid) ?? DEFAULT_KEY_ID,
        to: content.to,
        subject: content.subject,
        body: content.body,
      }),
    )
    .digest()
  // base64 非法时 Buffer.from 不抛异常，只给出长度不符的 buffer，下面挡住
  const actual = Buffer.from(String(signature.sig), 'base64')
  // 定长比较，且长度不符与内容不符返回同一句 reason：
  // 不按长度或逐字节耗时泄露任何「差多少」的信息
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { ok: false, reason: '签名不匹配：内容被篡改，或密钥不一致' }
  }
  return { ok: true, reason: '签名有效' }
}

/**
 * 把签名渲染成单行，用于邮件头 / HTTP 头。
 *
 * 头值不能含换行，也不能太长——base64 里只有 `+/=` 这几个需要留意的字符，
 * 直接分号分隔即可，不需要再编码一次。
 */
export function formatSignatureHeader(signature) {
  return `v=${signature.v};alg=${signature.alg};kid=${signature.kid};ts=${signature.ts};sig=${signature.sig}`
}

/** 解析单行形式的签名，失败返回 undefined */
export function parseSignatureHeader(value) {
  const text = str(value)
  if (text === undefined) return undefined
  const fields = {}
  for (const part of text.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    fields[part.slice(0, index).trim()] = part.slice(index + 1).trim()
  }
  if (typeof fields.sig !== 'string' || fields.sig === '') return undefined
  return {
    v: Number(fields.v),
    alg: fields.alg,
    kid: fields.kid ?? DEFAULT_KEY_ID,
    ts: Number(fields.ts),
    sig: fields.sig,
  }
}

/**
 * 把签名渲染成正文末尾的签名块。
 *
 * 之所以要做成人能读的块而不是只放头：邮件头在多次转发、被客户端折叠、
 * 被网关改写后经常丢；群消息根本没有自定义头。留在正文里最耐造，
 * 收件方复制出来就能验。
 */
export function renderSignatureBlock(signature) {
  return [
    BLOCK_BEGIN,
    `v: ${signature.v}`,
    `alg: ${signature.alg}`,
    `kid: ${signature.kid}`,
    `ts: ${signature.ts}`,
    `sig: ${signature.sig}`,
    BLOCK_END,
  ].join('\n')
}

function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * 把签名块附加到正文末尾。
 *
 * HTML 用 `<pre>`：签名块是预格式化文本，放进 `div` 会被折叠掉换行，
 * 收件方复制出来就对不上了。
 */
export function appendSignatureBlock(body, signature, format) {
  const block = renderSignatureBlock(signature)
  if (format === 'html') return `${body}\n<pre>${escapeHtml(block)}</pre>`
  return `${body}\n\n${block}`
}

/**
 * 从正文里剥离签名块，返回签名前的原文与解析出的签名。
 *
 * **校验的第一步就是调它**：被签的材料是**不含签名块**的正文，
 * 不剥离就永远验不过——那是鸡生蛋问题。
 */
export function extractSignatureBlock(text) {
  const value = String(text ?? '')
  const begin = value.lastIndexOf(BLOCK_BEGIN)
  if (begin < 0) return { body: value, signature: undefined }
  const end = value.indexOf(BLOCK_END, begin)
  if (end < 0) return { body: value, signature: undefined }

  const fields = {}
  for (const line of value.slice(begin, end + BLOCK_END.length).split('\n')) {
    const match = /^([A-Za-z]+):\s*(.+)$/.exec(line.trim())
    if (match !== null) fields[match[1]] = match[2]
  }
  if (typeof fields.sig !== 'string' || fields.sig === '') {
    return { body: value, signature: undefined }
  }
  return {
    body: value.slice(0, begin).replace(/\s+$/, ''),
    signature: {
      v: Number(fields.v),
      alg: fields.alg,
      kid: fields.kid ?? DEFAULT_KEY_ID,
      ts: Number(fields.ts),
      sig: fields.sig,
    },
  }
}

/**
 * 校验一段「已送达内容」：自动剥离正文里的签名块再验。
 *
 * 这是给接收侧用的一站式入口——内网服务、运维脚本、另一个插件拿到
 * 收到的正文、主题、收件人后直接调它。
 *
 * @param {{ to: string[], subject?: string, body: string }} content
 * @param {object} options 同 `verifyContent`，另可传 `maxAgeSec`
 */
export async function verifyDelivered(content, options = {}) {
  const { body, signature } = extractSignatureBlock(content.body)
  if (signature === undefined) return { ok: false, reason: '正文中未找到签名块' }
  return verifyContent({ ...content, body }, signature, options)
}

/**
 * 解析签名落位配置。
 *
 * `both`（默认）头与正文都写——头方便程序读，正文耐转发；
 * `header` 只写头，正文干净；`body` 只写正文。
 *
 * webhook 通道没有自定义头，那里的 `header` 会自然退化成只落正文。
 */
export function resolvePlacement(options = {}) {
  const placement = str(options.placement) ?? 'both'
  return {
    placement,
    header: placement !== 'body',
    body: placement !== 'header',
  }
}

/**
 * 给自检输出用的一句话状态。
 *
 * 刻意把「启用了但没配密钥」单独说出来：这种配置下信件会**静默不带签名**，
 * 在自检里讲清楚，比让人收到信后才发现强。
 */
export function signatureNote(options = {}) {
  if (options.enabled !== true) return '内容签名未启用'
  if (str(options.secret) === undefined) {
    return '内容签名已启用但缺密钥（实际不会签名）'
  }
  return `内容签名已启用（keyId=${str(options.keyId) ?? DEFAULT_KEY_ID}）`
}
