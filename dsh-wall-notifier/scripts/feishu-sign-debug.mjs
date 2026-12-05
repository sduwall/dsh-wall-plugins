/**
 * 飞书加签实证诊断（一次性排障工具，不进测试套件）。
 *
 * 直接复用 src/adapter.js 的 buildWebhookPayload —— 也就是真实发送路径用的
 * 同一套加签逻辑，保证本脚本算出的 timestamp/sign 与 live-check.mjs --send
 * 完全一致，不会漂移。
 *
 * 用途：当 --send 报 19021 而你又确信密钥正确时，把这里打印的 timestamp/sign
 * 拿去飞书后台 群机器人 → 安全设置 → 签名校验 工具核对。
 *   - 飞书工具显示的 sign == 这里打印的 sign → 密钥一致（查运行环境）
 *   - 飞书工具显示的 sign ≠ 这里打印的 sign → 密钥不一致，回去重复制
 *
 * 用法：
 *   export NOTIFIER_FEISHU_URL='https://open.feishu.cn/open-apis/bot/v2/hook/xxxx'
 *   export NOTIFIER_FEISHU_SECRET='飞书加签密钥'
 *   node scripts/feishu-sign-debug.mjs
 */

import { buildWebhookPayload } from '../src/adapter.js'

const env = (name) => {
  const v = process.env[name]
  return v === undefined || v === '' ? undefined : v.trim()
}

const url = env('NOTIFIER_FEISHU_URL')
const secret = env('NOTIFIER_FEISHU_SECRET')

function fail(msg) {
  console.error(`✗ ${msg}`)
  process.exit(1)
}

if (url === undefined) fail('未设置 NOTIFIER_FEISHU_URL')
if (secret === undefined) fail('未设置 NOTIFIER_FEISHU_SECRET（这就是「平台加签未配置」的原因）')

// 1) 密钥指纹：让你肉眼比对，不打印完整密钥本体
console.log('── 密钥指纹 ───────────────────────────────────────────')
console.log(`长度            : ${secret.length}`)
console.log(`含空白字符      : ${/\s/.test(secret) ? '是（异常！密钥里不应有空格/换行）' : '否'}`)
console.log(`首尾 3 字符     : ${JSON.stringify(secret.slice(0, 3) + '…' + secret.slice(-3))}`)
console.log('   ↑ 去飞书后台群机器人 → 安全设置 → 加签，核对首尾字符是否一致')

// 2) 用真实发送路径（adapter.buildWebhookPayload）构造带签名的报文
const { payload } = await buildWebhookPayload(
  'feishu',
  { body: 'dsh-wall-notifier 加签诊断（可忽略此消息）' },
  secret,
)

console.log('')
console.log('── 本次请求的 timestamp / sign ────────────────────────')
console.log(`timestamp : ${payload.timestamp}`)
console.log(`sign      : ${payload.sign}`)
console.log('')
console.log('把上面两行拿到飞书后台「签名校验」工具：')
console.log('  飞书显示的 sign == 上面的 sign → 密钥一致（查运行环境）')
console.log('  飞书显示的 sign ≠ 上面的 sign → 密钥不一致（重复制）')

// 3) 真发一次，打印飞书原始回执
console.log('')
console.log('── 真发请求 ───────────────────────────────────────────')
try {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const text = await res.text()
  console.log(`HTTP ${res.status}`)
  console.log(text)
} catch (err) {
  console.error(`✗ 请求失败：${err.message}`)
  process.exit(1)
}
