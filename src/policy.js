/**
 * 发送前的目标校验。
 *
 * 发送邮件与消息是**不可逆的外部副作用**：消息发出去就收不回，邮件进了别人
 * 收件箱更是如此。模型的收件人判断又可能来自被污染的上下文（邮件正文、网页
 * 内容里的诱导），所以这里必须在插件侧再做一次硬校验，不能只靠提示词约束。
 *
 * 三条防线，命中任意一条即拒绝：
 * 1. `allowedTargets`：完整地址白名单（最严格，适合固定收件人）；
 * 2. `allowedDomains`：域名白名单（适合「只允许发到公司内部」）；
 * 3. `allowExternal`：是否放行白名单外的地址，默认 false。
 *
 * @module
 */

/** 粗略的邮箱形态检查，只用于给出可读的报错，不作为安全边界 */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * 校验一批收件人是否被允许。
 *
 * @param {string[]} to 收件人地址列表
 * @param {object} policy 配置中的 policy 段
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkRecipients(to, policy = {}) {
  if (!Array.isArray(to) || to.length === 0) {
    return { ok: false, reason: '收件人为空' }
  }
  const targets = new Set(
    Array.isArray(policy.allowedTargets) ? policy.allowedTargets.filter((v) => typeof v === 'string') : [],
  )
  const domains = new Set(
    Array.isArray(policy.allowedDomains) ? policy.allowedDomains.filter((v) => typeof v === 'string') : [],
  )
  const allowExternal = policy.allowExternal === true

  for (const raw of to) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      return { ok: false, reason: '收件人不能为空' }
    }
    const address = raw.trim()
    if (targets.has(address)) continue
    const at = address.lastIndexOf('@')
    // 群机器人场景传的不是邮箱（如群名 / userid），此时只能靠完整地址白名单
    if (at <= 0) {
      if (allowExternal) continue
      return { ok: false, reason: `收件人 ${address} 不在白名单内` }
    }
    const domain = address.slice(at + 1).toLowerCase()
    if (domains.has(domain)) continue
    if (allowExternal && EMAIL_PATTERN.test(address)) continue
    return {
      ok: false,
      reason: `收件人 ${address} 不在白名单内${domains.size > 0 ? `（允许的域名：${[...domains].join(', ')}）` : ''}`,
    }
  }
  return { ok: true }
}

/**
 * 把用户填的地址文本解析成列表。
 *
 * 同时接受换行与逗号分隔——界面表单里换行更自然，而模型调用时更常给逗号。
 *
 * @param {unknown} value 原始输入
 * @returns {string[]}
 */
export function parseRecipients(value) {
  if (Array.isArray(value)) {
    return value
      .flatMap((item) => String(item).split(/[\n,;]/))
      .map((item) => item.trim())
      .filter((item) => item !== '')
  }
  if (typeof value !== 'string') return []
  return value
    .split(/[\n,;]/)
    .map((item) => item.trim())
    .filter((item) => item !== '')
}
