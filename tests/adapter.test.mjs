/**
 * 适配层测试：验证各接入形态对 `text` / `markdown` / `html` 的处理。
 *
 * 直接运行文件（避免 node --test 在受限沙箱下的子进程限制），
 * 用打桩的 fetch 拦截请求，不触网。
 *
 * @module
 */

import assert from 'node:assert/strict'
import { buildWebhookPayload, createAdapters, resolveSmtpOptions } from '../src/adapter.js'

/** 捕获最近一次请求，替代真实 fetch */
function stubFetch() {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: true,
      status: 200,
      text: async () => '{"errcode":0,"errmsg":"ok"}',
    }
  }
  return calls
}

const REQ = { to: ['someone@example.com'], subject: '构建完成', body: '# 标题\n正文内容' }

async function testHttpMode() {
  const calls = stubFetch()
  const { mail } = await createAdapters({
    mail: { mode: 'http', http: { url: 'https://intranet.example.com/api/mail/send', token: 't' } },
  })
  const result = await mail.send({ ...REQ, format: 'markdown' })
  const sent = JSON.parse(calls[0].init.body)
  assert.equal(sent.format, 'markdown', 'http 模式应原样透传 format')
  assert.equal(sent.to[0], 'someone@example.com')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer t')
  assert.equal(result.format, 'markdown')
  console.log('ok  http 模式原样透传 format')
}

async function testWebhookMarkdown() {
  const calls = stubFetch()

  const wecom = (await createAdapters({
    im: { mode: 'webhook', webhook: { platform: 'wecom', url: 'https://qyapi.weixin.qq.com/x' } },
  })).im
  let result = await wecom.send({ ...REQ, format: 'markdown' })
  assert.equal(JSON.parse(calls.at(-1).init.body).msgtype, 'markdown', '企微应发 markdown 类型')
  assert.equal(result.format, 'markdown')

  const dingtalk = (await createAdapters({
    im: { mode: 'webhook', webhook: { platform: 'dingtalk', url: 'https://oapi.dingtalk.com/x', secret: 'SECxxx' } },
  })).im
  result = await dingtalk.send({ ...REQ, format: 'markdown' })
  const dingPayload = JSON.parse(calls.at(-1).init.body)
  assert.equal(dingPayload.msgtype, 'markdown', '钉钉应发 markdown 类型')
  assert.equal(dingPayload.markdown.title, '构建完成', '钉钉 markdown 的 title 必填')
  assert.ok(dingPayload.timestamp, '配了 secret 就应带 timestamp')
  assert.ok(dingPayload.sign, '配了 secret 就应带 sign')
  assert.equal(result.format, 'markdown')

  // 飞书没有 markdown 消息类型，必须走 interactive 卡片 + lark_md
  const feishu = (await createAdapters({
    im: { mode: 'webhook', webhook: { platform: 'feishu', url: 'https://open.feishu.cn/x' } },
  })).im
  result = await feishu.send({ ...REQ, format: 'markdown' })
  const feishuPayload = JSON.parse(calls.at(-1).init.body)
  assert.equal(feishuPayload.msg_type, 'interactive', '飞书 markdown 必须走 interactive 卡片')
  assert.equal(feishuPayload.card.elements[0].text.tag, 'lark_md', '卡片正文应用 lark_md 标签')
  assert.equal(feishuPayload.card.header.title.content, '构建完成', '卡片标题应取 subject')
  assert.equal(result.format, 'markdown')

  console.log('ok  webhook 三平台均支持 markdown')
}

async function testSignTimestampUnit() {
  const calls = stubFetch()

  // 钉钉毫秒、飞书秒：单位搞错会报签名校验失败或 timestamp 不在一小时内
  const dingtalk = (await createAdapters({
    im: { mode: 'webhook', webhook: { platform: 'dingtalk', url: 'https://oapi.dingtalk.com/x', secret: 'SEC1' } },
  })).im
  await dingtalk.send({ to: ['g'], body: 'x' })
  const dingTs = JSON.parse(calls.at(-1).init.body).timestamp
  assert.ok(String(dingTs).length >= 13, `钉钉时间戳应为毫秒，实际 ${dingTs}`)

  const feishu = (await createAdapters({
    im: { mode: 'webhook', webhook: { platform: 'feishu', url: 'https://open.feishu.cn/x', secret: 'SEC2' } },
  })).im
  await feishu.send({ to: ['g'], body: 'x' })
  const feishuTs = JSON.parse(calls.at(-1).init.body).timestamp
  assert.ok(String(feishuTs).length === 10, `飞书时间戳应为秒，实际 ${feishuTs}`)

  console.log('ok  加签时间戳单位：钉钉毫秒、飞书秒')
}

async function testFeishuSignAlgorithm() {
  // 飞书加签算法与钉钉不同：HMAC 的 key = `${timestamp}\n${secret}`、msg = 空串。
  // 曾错用钉钉算法（key=secret、msg=timestamp\nsecret）导致稳定报 19021。
  // 这条测试锁死正确形式，被改回钉钉形式时立刻失败。
  const { createHmac } = await import('node:crypto')
  const { payload } = await buildWebhookPayload('feishu', { to: ['g'], body: 'x' }, 'FEISHU_SECRET')
  const { timestamp, sign } = payload

  // 正确（飞书）形式：key = timestamp\nsecret，msg = 空串
  const expected = createHmac('sha256', `${timestamp}\nFEISHU_SECRET`).digest('base64')
  assert.equal(sign, expected, '飞书 sign 必须是 key=timestamp\\nsecret、msg=空串')

  // 错误（钉钉）形式：key = secret、msg = timestamp\nsecret —— 必须不相等
  const wrong = createHmac('sha256', 'FEISHU_SECRET').update(`${timestamp}\nFEISHU_SECRET`).digest('base64')
  assert.notEqual(sign, wrong, '飞书 sign 绝不能是钉钉算法（key=secret, msg=...）')

  console.log('ok  飞书加签算法：key=timestamp\\nsecret、msg=空串（与钉钉相反）')
}

async function testSmtpPreset() {
  // 参数解析是纯函数，不碰 nodemailer，可以无条件验证
  const resolved = resolveSmtpOptions({ preset: 'netease-163', user: 'me@163.com', pass: 'x' })
  assert.equal(resolved.host, 'smtp.163.com', '163 预设应给出正确的 host')
  assert.equal(resolved.port, 465, '163 走 465 SSL')
  assert.equal(resolved.secure, true)
  assert.equal(resolved.endpoint, 'smtp.163.com:465 (SSL)')
  assert.equal(resolved.sender, 'me@163.com', '未配 from 时发件人回落认证账号')
  assert.match(resolved.hint, /授权码/, '应提示去哪儿取授权码')

  // 显式配置必须压过预设，否则手写地址的人会被预设悄悄改写
  const overridden = resolveSmtpOptions({
    preset: 'netease-163', host: 'smtp.corp.com', port: 25, secure: false, user: 'a@b.com',
  })
  assert.equal(overridden.endpoint, 'smtp.corp.com:25', '显式配置应覆盖预设，且不误加 SSL 标记')

  // 465 + secure:false 是自相矛盾的组合：明文连隐式 TLS 端口，服务端握手前就断连，
  // nodemailer 只会报「Unexpected socket close」，必须在解析阶段挡住并说清原因。
  assert.throws(
    () => resolveSmtpOptions({ preset: 'netease-163', user: 'me@163.com', secure: false }),
    /465 是隐式 TLS 端口/,
    '465 端口配 secure:false 应立刻报错',
  )
  // 但换成 587 明文握手是合法组合，不能被上面的保护误伤
  const starttls = resolveSmtpOptions({
    preset: 'netease-163', port: 587, secure: false, user: 'me@163.com',
  })
  assert.equal(starttls.endpoint, 'smtp.163.com:587', '587 + secure:false 是合法的 STARTTLS 组合')

  // 网易会拒收发件人与认证账号不一致的信（553），这里就该挡住，别等 SMTP 报错
  assert.throws(
    () => resolveSmtpOptions({ preset: 'netease-163', user: 'me@163.com', from: 'other@163.com' }),
    /发件人必须与认证账号一致/,
  )

  // 未知预设：自检给失败结论，不抛异常
  const bad = await createAdapters({ mail: { mode: 'smtp', smtp: { preset: 'not-a-preset' } } })
  const badResult = await bad.mail.verify()
  assert.equal(badResult.ok, false, '未知预设应自检失败')
  assert.match(badResult.detail, /不支持的 SMTP 预设/, '失败信息应列出可用预设')

  const { mail } = await createAdapters({
    mail: { mode: 'smtp', smtp: { preset: 'netease-163', user: 'me@163.com', pass: 'x' } },
  })
  assert.equal(mail.default, 'smtp', 'mode 应成为默认通道')

  let hasNodemailer = true
  try {
    await import('nodemailer')
  } catch {
    hasNodemailer = false
  }
  if (!hasNodemailer) {
    const result = await mail.verify()
    assert.equal(result.ok, false, '缺依赖时自检应失败而不是崩溃')
    assert.match(result.detail, /nodemailer/, '应给出安装提示')
    console.log('ok  SMTP 预设：163 参数已解析（环境缺 nodemailer，只验证错误提示）')
    return
  }

  // 装了依赖时**不去连 163**：测试不该触网，也不该依赖任何人的真实凭据。
  // 换一个必然连不上的本地端口，验证「连不通」同样是结构化失败而不是抛异常。
  const unreachable = await createAdapters({
    mail: { mode: 'smtp', smtp: { host: '127.0.0.1', port: 1, secure: false, user: 'a@b.com', pass: 'x' } },
  })
  const failed = await unreachable.mail.verify()
  assert.equal(failed.ok, false, '连不上时应自检失败')
  assert.match(
    failed.detail,
    /ECONNREFUSED|ECONN|refused|ETIMEDOUT|timeout|无法连接/i,
    `应带出连接错误，实际：${failed.detail}`,
  )
  console.log('ok  SMTP 预设解析；连不上时自检给结构化失败而非异常')
}

async function testWebhookHtmlDowngrade() {
  const calls = stubFetch()
  const wecom = (await createAdapters({
    im: { mode: 'webhook', webhook: { platform: 'wecom', url: 'https://qyapi.weixin.qq.com/x' } },
  })).im
  const result = await wecom.send({ ...REQ, body: '<div>你好</div>', format: 'html' })
  const payload = JSON.parse(calls.at(-1).init.body)
  assert.equal(payload.msgtype, 'text', 'HTML 应降级为 text')
  assert.equal(payload.text.content.includes('<div>'), false, '降级后不应残留标签')
  assert.ok(payload.text.content.includes('你好'), '降级后正文应保留')
  assert.equal(result.format, 'text')
  assert.ok(result.detail.includes('不支持 HTML'), '降级必须在 detail 里说明')

  console.log('ok  webhook 的 HTML 降级为纯文本且被明确告知')
}

async function testMissingSubjectFallback() {
  const calls = stubFetch()
  const dingtalk = (await createAdapters({
    im: { mode: 'webhook', webhook: { platform: 'dingtalk', url: 'https://oapi.dingtalk.com/x' } },
  })).im
  // 模型经常只给 body 不给 subject，而钉钉 markdown 的 title 必填
  await dingtalk.send({ to: ['g'], body: '第一行内容\n第二行', format: 'markdown' })
  const payload = JSON.parse(calls.at(-1).init.body)
  assert.equal(payload.markdown.title, '第一行内容', 'title 应回落到正文首行')

  console.log('ok  缺 subject 时 title 回落正文首行')
}

async function testUnconfiguredErrors() {
  // 任何请求都不该发出去：url 未配置必须在 fetch 之前就拒绝。
  // 兜个底，真发请求就让测试炸掉。
  globalThis.fetch = async () => {
    throw new Error('未配置时不应发起请求')
  }
  // mode 由 Schema 提供默认值，这里显式写出，不走 undefined 分支
  const http = await createAdapters({ mail: { mode: 'http' }, im: { mode: 'http' } })
  await assert.rejects(
    () => http.mail.send({ to: ['a@b.com'], body: 'x' }),
    /未配置接口地址/,
    '未配置 url 应报明确错误',
  )
  const webhook = await createAdapters({ im: { mode: 'webhook' } })
  await assert.rejects(
    () => webhook.im.send({ to: ['g'], body: 'x' }),
    /未配置 webhook 地址/,
    '未配置 webhook url 应报明确错误',
  )
  console.log('ok  未配置时给出可读错误且不发请求')
}

async function testBusinessErrorDetected() {
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '{"errcode":40001,"errmsg":"invalid"}' })
  const wecom = (await createAdapters({
    im: { mode: 'webhook', webhook: { platform: 'wecom', url: 'https://qyapi.weixin.qq.com/x' } },
  })).im
  await assert.rejects(() => wecom.send({ to: ['g'], body: 'x' }), /业务错误/, 'HTTP 200 但有 errcode 应判失败')
  console.log('ok  HTTP 200 携带 errcode 仍判为失败')
}

async function testWebhookPayloadBuilder() {
  // 报文构造能脱离发送单独调用：webhook 通道发一次就是真发了，
  // 群里的显示效果只能靠看报文来排障
  const { payload, format } = await buildWebhookPayload('feishu', {
    to: ['g'], subject: 's', body: '<b>粗体</b>', format: 'html',
  })
  assert.equal(payload.msg_type, 'text', '飞书 HTML 应降级为 text')
  // 飞书 text 没有独立标题字段，subject 会拼进正文首行
  assert.equal(payload.content.text, 's\n粗体', '降级后应去标签并保留 subject 首行')
  assert.equal(format, 'text')

  await assert.rejects(
    () => buildWebhookPayload('carrier-pigeon', { to: ['g'], body: 'x' }),
    /不支持的平台/,
    '未知平台应报明确错误',
  )
  console.log('ok  报文构造可脱离发送单独校验（dry-run 排障用）')
}

async function testChannelSelection() {
  const calls = stubFetch()
  const { mail, im } = await createAdapters({
    mail: {
      mode: 'http',
      http: { url: 'https://intranet.example.com/api/mail' },
    },
    im: {
      mode: 'webhook',
      http: { url: 'https://intranet.example.com/api/im' },
      webhook: { platform: 'wecom', url: 'https://qyapi.weixin.qq.com/x' },
    },
  })
  assert.equal(im.default, 'webhook', '默认通道应取 mode')
  assert.deepEqual(im.channels, ['http', 'webhook'], '两类通道都应可用')
  assert.equal(mail.channels.length, 2, '邮件的 http / smtp 两条通道都应可用')

  // 默认走 mode 指定的通道
  await im.send({ to: ['g'], body: 'x' })
  assert.equal(calls.at(-1).url, 'https://qyapi.weixin.qq.com/x', '默认应走 webhook')

  // 本次临时换道，不需要改配置
  await im.send({ to: ['g'], body: 'x' }, { via: 'http' })
  assert.equal(calls.at(-1).url, 'https://intranet.example.com/api/im', 'via 应能临时换道')

  // 换道是单次行为，不该污染默认通道
  await im.send({ to: ['g'], body: 'x' })
  assert.equal(calls.at(-1).url, 'https://qyapi.weixin.qq.com/x', '默认通道不应被上一次 via 改写')

  await assert.rejects(
    () => im.send({ to: ['g'], body: 'x' }, { via: 'carrier-pigeon' }),
    /不支持的通道/,
    '未知通道应报明确错误并列出可用通道',
  )
  console.log('ok  多通道共存，via 可单次换道')
}

async function testLazyChannelBuild() {
  const calls = stubFetch()
  const { mail } = await createAdapters({
    mail: {
      mode: 'http',
      http: { url: 'https://intranet.example.com/api/mail' },
      smtp: { host: 'smtp.intranet.example.com' },
    },
  })
  // 配了 smtp 但没用到：不该构建，更不该因为缺依赖而连累默认通道
  await mail.send({ to: ['a@b.com'], body: 'x' })
  assert.equal(calls.length, 1, '默认通道应正常发送')

  let hasNodemailer = true
  try {
    await import('nodemailer')
  } catch {
    hasNodemailer = false
  }
  if (!hasNodemailer) {
    await assert.rejects(
      () => mail.send({ to: ['a@b.com'], body: 'x' }, { via: 'smtp' }),
      /nodemailer/,
      '缺依赖只应在该通道真正被调用时才报错',
    )
  }
  console.log('ok  通道懒构建：未用到的通道不影响默认通道')
}

const original = globalThis.fetch
try {
  await testHttpMode()
  await testWebhookMarkdown()
  await testWebhookHtmlDowngrade()
  await testMissingSubjectFallback()
  await testUnconfiguredErrors()
  await testBusinessErrorDetected()
  await testSignTimestampUnit()
  await testFeishuSignAlgorithm()
  await testWebhookPayloadBuilder()
  await testChannelSelection()
  await testLazyChannelBuild()
  await testSmtpPreset()
  console.log('\nall adapter tests passed')
} finally {
  globalThis.fetch = original
}
