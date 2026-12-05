/**
 * 真机连通性验证：用**真实凭据**跑一遍 网易 163 SMTP + 飞书群机器人。
 *
 * 装进 DSH 之前先在这里验一遍配置，比装完再debug快得多：
 * 邮箱授权码填错、飞书加签密钥填错、机器人被关键词拦掉——这些问题
 * 在这里都能一句人话看出来，而不是等到模型调用时才抛个 SMTP 错误码。
 *
 * 用法（PowerShell）：
 *   $env:NOTIFIER_MAIL_USER = 'your_bot@163.com'
 *   $env:NOTIFIER_MAIL_PASS = 'ABCDEFGHIJKLMNOP'          # 16 位授权码
 *   $env:NOTIFIER_FEISHU_URL = 'https://open.feishu.cn/open-apis/bot/v2/hook/xxx'
 *   # $env:NOTIFIER_FEISHU_SECRET = 'xxxx'                 # 仅在飞书侧选了「加签」时
 *   node scripts/live-check.mjs            # 只自检，什么都不发
 *   node scripts/live-check.mjs --send     # 真发一封 + 一条群消息
 *
 * 默认只自检不发信：邮件默认发给自己（user → user），飞书则打印报文。
 * 想发到别的地址，设 NOTIFIER_MAIL_TO。
 *
 * 设了 NOTIFIER_SIGN_SECRET 就顺带验证签名链路（签名 → 剥离 → 校验 → 篡改检测），
 * 并且**实际发送也会带上签名**——签没签上，收到信一看便知。
 *
 * 注意：本脚本直接调用适配层，**不过 policy 白名单**——那是插件运行时的
 * 另一层保护，在这里绕开是为了单独验证「通道本身通不通」。
 */

import { createAdapters, buildWebhookPayload, resolveSmtpOptions } from '../src/adapter.js'
import { appendSignatureBlock, signContent, verifyDelivered } from '../src/signature.js'

/** 取环境变量，空串一律视为未设置 */
const env = (key) => {
  const value = process.env[key]?.trim()
  return value === undefined || value === '' ? undefined : value
}

const DO_SEND = process.argv.includes('--send')

const mailUser = env('NOTIFIER_MAIL_USER')
const mailPass = env('NOTIFIER_MAIL_PASS')
const mailTo = env('NOTIFIER_MAIL_TO')
const feishuUrl = env('NOTIFIER_FEISHU_URL')
const feishuSecret = env('NOTIFIER_FEISHU_SECRET')
const signSecret = env('NOTIFIER_SIGN_SECRET')

/** 设了密钥就启用签名，且实际发送也会带上 */
const SIG = signSecret === undefined ? {} : { enabled: true, secret: signSecret, keyId: 'live-check' }

const SAMPLE = {
  subject: 'dsh-wall-notifier 连通性验证',
  body: [
    '这是一条来自 dsh-wall-notifier 的验证消息。',
    '',
    '- 邮件通道：网易 163 SMTP（smtp.163.com:465 SSL）',
    '- 消息通道：飞书自定义机器人（markdown → interactive 卡片）',
  ].join('\n'),
}

function line(title, value, ok) {
  const mark = ok === undefined ? '·' : ok ? '✓' : '✗'
  console.log(`${mark} ${title}`)
  if (value !== undefined) console.log(`    ${value}`)
}

function section(title) {
  console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 52 - title.length))}`)
}

let failures = 0

// ---------------------------------------------------------------------------
section('邮件：网易 163 SMTP')
// ---------------------------------------------------------------------------
if (mailUser === undefined) {
  line('跳过', '未设置 NOTIFIER_MAIL_USER')
} else {
  try {
    const opts = resolveSmtpOptions({ preset: 'netease-163', user: mailUser, pass: mailPass })
    line('端点', opts.endpoint, true)
    line('发件人(MAIL FROM)', `${opts.sender}  （已强制等于认证账号，故 553 非 from 不一致所致）`, true)
    if (mailPass === undefined) {
      line('授权码', '未设置 NOTIFIER_MAIL_PASS —— 去邮箱【设置 → POP3/SMTP/IMAP】生成 16 位授权码', false)
      failures += 1
    } else if (mailPass.length !== 16) {
      line('授权码', `长度 ${mailPass.length}，网易的客户端授权码是 16 位，请确认没填成登录密码`, false)
      failures += 1
    } else {
      line('授权码', '已设置，长度 16', true)
    }

    const { mail } = await createAdapters({
      mail: { mode: 'smtp', smtp: { preset: 'netease-163', user: mailUser, pass: mailPass } },
      signature: SIG,
    })
    const result = await mail.verify()
    line('连通性自检', result.detail, result.ok)
    if (!result.ok) failures += 1

    if (DO_SEND && result.ok) {
      const to = mailTo === undefined ? [mailUser] : mailTo.split(/[,;\s]+/).filter(Boolean)
      const sent = await mail.send({ to, subject: SAMPLE.subject, body: SAMPLE.body, format: 'text' })
      line('已发送', `${to.join(', ')}  messageId=${sent.detail}`, true)
    } else if (DO_SEND) {
      line('跳过发送', '自检未通过，发了也是失败')
    }
    await mail.dispose()
  } catch (error) {
    line('异常', error instanceof Error ? error.message : String(error), false)
    failures += 1
  }
}

// ---------------------------------------------------------------------------
section('消息：飞书群机器人')
// ---------------------------------------------------------------------------
if (feishuUrl === undefined) {
  line('跳过', '未设置 NOTIFIER_FEISHU_URL')
} else {
  try {
    const { im } = await createAdapters({
      im: {
        mode: 'webhook',
        webhook: { platform: 'feishu', url: feishuUrl, secret: feishuSecret },
      },
      signature: SIG,
    })
    const result = await im.verify()
    line('配置自检', result.detail, result.ok)
    if (!result.ok) failures += 1

    // 打印报文：飞书 webhook 没法试探性自检，看报文是排障最直接的方式
    const { payload, format, downgraded } = await buildWebhookPayload(
      'feishu',
      { to: ['bot'], subject: SAMPLE.subject, body: SAMPLE.body, format: 'markdown' },
      feishuSecret,
    )
    line('报文（markdown → interactive + lark_md）', JSON.stringify(payload, null, 2).replace(/\n/g, '\n    '), true)
    line('实际格式', `${format}${downgraded === true ? '（已降级）' : ''}`, true)

    if (DO_SEND) {
      const sent = await im.send({
        to: ['bot'],
        subject: SAMPLE.subject,
        body: SAMPLE.body,
        format: 'markdown',
      })
      // 飞书即使丢弃消息也可能回 200，所以回执要自己看一眼
      line('已发送', sent.detail, true)
      console.log('    ⚠ 若开了「自定义关键词」，正文必须含关键词，否则飞书静默丢弃（仍返回 ok）')
    }
    await im.dispose()
  } catch (error) {
    line('异常', error instanceof Error ? error.message : String(error), false)
    failures += 1
  }
}

// ---------------------------------------------------------------------------
section('签名：出站内容签名')
// ---------------------------------------------------------------------------
if (signSecret === undefined) {
  line('跳过', '未设置 NOTIFIER_SIGN_SECRET（不启用签名则无需配置）')
} else {
  // 签名的自检不依赖任何通道：它是纯计算，断网也能验。
  // 但**篡改检测**比「验得过」更重要——只验正例的话，
  // 一个把签名算成常量的实现也能全部通过。
  const sample = {
    to: [mailTo ?? mailUser ?? 'someone@example.com'],
    subject: SAMPLE.subject,
    body: SAMPLE.body,
  }
  try {
    const signature = await signContent(sample, SIG)
    line('签名生成', `${signature.alg}  kid=${signature.kid}  ts=${signature.ts}`, true)

    const delivered = appendSignatureBlock(sample.body, signature, 'text')
    const verdict = await verifyDelivered({ ...sample, body: delivered }, SIG)
    line('往返校验', verdict.reason, verdict.ok)
    if (!verdict.ok) failures += 1

    const tampered = await verifyDelivered(
      { ...sample, body: delivered.replace('验证消息', '验证消息（已被篡改）') },
      SIG,
    )
    line('篡改检测', tampered.ok ? '改了内容仍然验过——这一定是 bug' : tampered.reason, !tampered.ok)
    if (tampered.ok) failures += 1

    const wrongKey = await verifyDelivered(
      { ...sample, body: delivered },
      { ...SIG, secret: `${signSecret}-wrong` },
    )
    line('换密钥检测', wrongKey.ok ? '用了别的密钥仍然验过——这一定是 bug' : wrongKey.reason, !wrongKey.ok)
    if (wrongKey.ok) failures += 1

    line('实际发送', SIG.enabled === true ? '本次发送会带上签名块' : '未启用', true)
  } catch (error) {
    line('异常', error instanceof Error ? error.message : String(error), false)
    failures += 1
  }
}

// ---------------------------------------------------------------------------
console.log('')
if (failures > 0) {
  console.log(`✗ ${failures} 项未通过`)
  process.exitCode = 1
} else {
  console.log(DO_SEND ? '✓ 全部通过，且已实际发送' : '✓ 自检通过（未发送任何内容，加 --send 才会真发）')
}
