/**
 * 内容签名测试：验证签名算得出、验得过、篡改后验不过。
 *
 * 直接运行文件（避免 node --test 在受限沙箱下的子进程限制）。
 * webhook / http 通道用打桩的 fetch 拦截，SMTP 走 `buildSmtpMessage` 纯函数——
 * **一律不触网**：SMTP 走裸 socket，fetch 打桩拦不住，也不该依赖真实凭据。
 *
 * @module
 */

import assert from 'node:assert/strict'
import {
  buildSmtpMessage,
  createAdapters,
  webhookMaterial,
} from '../src/adapter.js'
import {
  SIGNATURE_HEADER,
  appendSignatureBlock,
  extractSignatureBlock,
  formatSignatureHeader,
  parseSignatureHeader,
  resolvePlacement,
  signContent,
  verifyContent,
  verifyDelivered,
} from '../src/signature.js'

/** 捕获最近一次请求，替代真实 fetch */
function stubFetch() {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, text: async () => '{"errcode":0,"errmsg":"ok"}' }
  }
  return calls
}

const SIG = { enabled: true, secret: 'unit-test-secret', keyId: 'k1' }
const REQ = { to: ['someone@example.com'], subject: '构建完成', body: '流水线 #123 已通过' }

async function testDisabledByDefault() {
  // 默认关闭：没开就不该有任何签名痕迹，正文一个字符都不能动
  assert.equal(await signContent(REQ, {}), undefined, '未启用时不应产生签名')
  assert.equal(
    await signContent(REQ, { enabled: true }),
    undefined,
    '启用了但缺密钥时也不应产生签名——静默发个空签名比不签更糟',
  )
  assert.equal(await signContent(REQ, { enabled: false, secret: 's' }), undefined)
  console.log('ok  未启用 / 缺密钥时不签名，也不改动正文')
}

async function testRoundTrip() {
  const signature = await signContent(REQ, SIG)
  assert.ok(signature, '应产生签名')
  assert.equal(signature.v, 1)
  assert.equal(signature.kid, 'k1')

  // 签的是**不含签名块**的正文：先验原样内容
  const ok = await verifyContent(REQ, signature, SIG)
  assert.equal(ok.ok, true, `原样内容应验过：${ok.reason}`)

  // 再走一遍「附加签名块 → 剥离 → 校验」的完整链路
  const delivered = appendSignatureBlock(REQ.body, signature, 'text')
  const verdict = await verifyDelivered({ ...REQ, body: delivered }, SIG)
  assert.equal(verdict.ok, true, `往返校验应通过：${verdict.reason}`)
  console.log('ok  签名往返：附加 → 剥离 → 校验通过')
}

async function testTamperDetection() {
  const signature = await signContent(REQ, SIG)

  const cases = [
    ['改正文', { ...REQ, body: '流水线 #123 已通过（已修复）' }],
    ['改主题', { ...REQ, subject: '构建失败' }],
    // 换收件人重放：把一封签过名的信发给别人，必须验不过
    ['换收件人', { ...REQ, to: ['attacker@example.com'] }],
    ['多了个收件人', { ...REQ, to: ['someone@example.com', 'attacker@example.com'] }],
  ]
  for (const [label, content] of cases) {
    const verdict = await verifyContent(content, signature, SIG)
    assert.equal(verdict.ok, false, `${label} 后应验不过`)
    assert.match(verdict.reason, /签名不匹配/, `${label} 的失败原因应说明是签名问题`)
  }

  // 换密钥
  const other = await verifyContent(REQ, signature, { ...SIG, secret: 'another-secret' })
  assert.equal(other.ok, false, '换密钥应验不过')

  // 换 kid：kid 进签名材料，防止攻击者把签名挪到另一把密钥下验
  const otherKid = await verifyContent(REQ, { ...signature, kid: 'k2' }, SIG)
  assert.equal(otherKid.ok, false, '改 kid 应验不过')

  // 版本与算法
  assert.equal((await verifyContent(REQ, { ...signature, v: 99 }, SIG)).ok, false, '未知版本应拒绝')
  assert.equal(
    (await verifyContent(REQ, { ...signature, alg: 'MD5' }, SIG)).ok,
    false,
    '未知算法应拒绝——防降级到弱算法',
  )
  assert.equal((await verifyContent(REQ, undefined, SIG)).ok, false, '缺签名应拒绝')
  console.log('ok  篡改正文/主题/收件人/密钥/kid/版本 一律验不过')
}

async function testExpiry() {
  // 时效窗口只有在能固定「现在」时才测得出来：手动改签名里的 ts 会同时让
  // 签名本身失效，验出来的是「签名不匹配」而不是「过期」——那等于没测时效。
  const T = 1_800_000_000
  const signature = await signContent(REQ, { ...SIG, nowSec: T })
  const at = (offset) => ({ ...SIG, maxAgeSec: 3600, nowSec: T + offset })

  const fresh = await verifyContent(REQ, signature, at(0))
  assert.equal(fresh.ok, true, `新鲜签名应验过：${fresh.reason}`)

  const stale = await verifyContent(REQ, signature, at(7200))
  assert.equal(stale.ok, false, '两小时前的签名应过期')
  assert.match(stale.reason, /过有效期/, '失败原因应说明是时效，而不是含糊的签名不匹配')

  const edge = await verifyContent(REQ, signature, at(3599))
  assert.equal(edge.ok, true, '窗口内最后一秒仍应放行')

  // 来自未来的签名：把时钟往前调是绕过时效的常见手法
  const future = await verifyContent(REQ, signature, at(-7200))
  assert.equal(future.ok, false, '来自遥远未来的签名应验不过')
  assert.match(future.reason, /过有效期/)

  // 但要容忍少量时钟偏差，否则时钟略慢的正常环境会被全部误判
  const skewed = await verifyContent(REQ, signature, at(-10))
  assert.equal(skewed.ok, true, '少量时钟偏差（签名看似来自 10 秒后）应放行')

  // maxAgeSec=0 表示不校验时间
  const noWindow = await verifyContent(REQ, signature, { ...SIG, maxAgeSec: 0, nowSec: T + 99999 })
  assert.equal(noWindow.ok, true, 'maxAgeSec=0 应表示不校验时间')
  console.log('ok  时效窗口：过期与未来时间戳被拒，少量时钟偏差放行')
}

async function testHeaderFormat() {
  const signature = await signContent(REQ, SIG)
  const header = formatSignatureHeader(signature)
  assert.equal(header.includes('\n'), false, '头值不能含换行')

  const parsed = parseSignatureHeader(header)
  assert.deepEqual(parsed, signature, '单行格式应能无损往返')

  const verdict = await verifyContent(REQ, parsed, SIG)
  assert.equal(verdict.ok, true, '从头里解析出的签名应验得过')

  assert.equal(parseSignatureHeader(''), undefined, '空头值应解析失败')
  assert.equal(parseSignatureHeader('garbage'), undefined, '无 sig 字段应解析失败')
  console.log('ok  邮件头单行格式可无损往返')
}

async function testPlacement() {
  assert.deepEqual(resolvePlacement({}), { placement: 'both', header: true, body: true })
  assert.equal(resolvePlacement({ placement: 'header' }).body, false)
  assert.equal(resolvePlacement({ placement: 'body' }).header, false)

  const signature = await signContent(REQ, SIG)

  const both = buildSmtpMessage({
    from: 'bot@example.com',
    to: REQ.to,
    subject: REQ.subject,
    body: REQ.body,
    format: 'text',
    signature,
    placement: 'both',
  })
  assert.ok(both.headers?.[SIGNATURE_HEADER], 'both 应写邮件头')
  assert.ok(both.text.includes('BEGIN NOTIFIER SIGNATURE'), 'both 应写正文')

  const headerOnly = buildSmtpMessage({
    from: 'bot@example.com',
    to: REQ.to,
    subject: REQ.subject,
    body: REQ.body,
    format: 'text',
    signature,
    placement: 'header',
  })
  assert.ok(headerOnly.headers?.[SIGNATURE_HEADER], 'header 应写邮件头')
  assert.equal(
    headerOnly.text.includes('BEGIN NOTIFIER SIGNATURE'),
    false,
    'header 模式不该动正文',
  )

  const bodyOnly = buildSmtpMessage({
    from: 'bot@example.com',
    to: REQ.to,
    subject: REQ.subject,
    body: REQ.body,
    format: 'text',
    signature,
    placement: 'body',
  })
  assert.equal(bodyOnly.headers, undefined, 'body 模式不该写邮件头')
  assert.ok(bodyOnly.text.includes('BEGIN NOTIFIER SIGNATURE'), 'body 应写正文')

  // 未签名时正文必须原样，一个字符都不许加
  const plain = buildSmtpMessage({
    from: 'bot@example.com',
    to: REQ.to,
    subject: REQ.subject,
    body: REQ.body,
    format: 'text',
  })
  assert.equal(plain.text, REQ.body, '未签名时正文应原样')
  assert.equal(plain.headers, undefined, '未签名时不应有签名头')
  console.log('ok  三种落位（both / header / body）行为正确，未签名时零改动')
}

async function testHtmlMail() {
  const html = '<div>流水线 <b>#456</b> 已通过</div>'
  // HTML 邮件的纯文本备选由 stripTags 得到，签名覆盖的是那份纯文本
  const plain = '流水线 #456 已通过'
  const signatureForPlain = await signContent(
    { to: REQ.to, subject: REQ.subject, body: plain },
    SIG,
  )
  // 换内容必须换签名，否则等于签名没覆盖到正文
  const other = await signContent({ to: REQ.to, subject: REQ.subject, body: '别的正文' }, SIG)
  const message = buildSmtpMessage({
    from: 'bot@example.com',
    to: REQ.to,
    subject: REQ.subject,
    body: html,
    format: 'html',
    signature: signatureForPlain,
    placement: 'both',
  })
  assert.ok(message.html.includes('<pre>'), 'HTML 签名块应用 <pre> 包住，否则换行被折叠')
  assert.ok(message.text.includes('BEGIN NOTIFIER SIGNATURE'), '纯文本备选也应带签名块')

  // 收件方从纯文本视图验签
  const verdict = await verifyDelivered(
    { to: REQ.to, subject: REQ.subject, body: message.text },
    SIG,
  )
  assert.equal(verdict.ok, true, `HTML 邮件的纯文本视图应验得过：${verdict.reason}`)
  assert.notEqual(other.sig, signatureForPlain.sig, '不同内容应给出不同签名')
  console.log('ok  HTML 邮件：签名块用 <pre>，纯文本备选可验签')
}

async function testHttpChannel() {
  const calls = stubFetch()
  const { mail } = await createAdapters({
    mail: { mode: 'http', http: { url: 'https://intranet.example.com/api/mail' } },
    signature: SIG,
  })
  const result = await mail.send({ ...REQ, format: 'text' })
  assert.equal(result.signed, true, '回执应标明已签名')

  const sent = JSON.parse(calls.at(-1).init.body)
  assert.ok(sent.signature, '签名应进请求体')
  const header = calls.at(-1).init.headers[SIGNATURE_HEADER]
  assert.ok(header, '签名应进请求头')

  // 内网接口拿到的信封与签名材料完全一致，直接验
  const verdict = await verifyContent(
    { to: sent.to, subject: sent.subject, body: sent.body },
    sent.signature,
    SIG,
  )
  assert.equal(verdict.ok, true, `http 通道验签应通过：${verdict.reason}`)

  // 关掉签名后不应有任何痕迹
  const calls2 = stubFetch()
  const unsigned = await createAdapters({
    mail: { mode: 'http', http: { url: 'https://intranet.example.com/api/mail' } },
  })
  const plainResult = await unsigned.mail.send({ ...REQ, format: 'text' })
  assert.equal(plainResult.signed, false)
  const plainSent = JSON.parse(calls2.at(-1).init.body)
  assert.equal(plainSent.signature, undefined, '未启用时请求体不该有 signature 字段')
  assert.equal(
    calls2.at(-1).init.headers[SIGNATURE_HEADER],
    undefined,
    '未启用时不该有签名头',
  )
  console.log('ok  http 通道：签名进头与体，关闭后零痕迹')
}

async function testWebhookChannel() {
  const platforms = [
    ['wecom', 'https://qyapi.weixin.qq.com/x'],
    ['dingtalk', 'https://oapi.dingtalk.com/x'],
    ['feishu', 'https://open.feishu.cn/x'],
  ]
  for (const [platform, url] of platforms) {
    const calls = stubFetch()
    const { im } = await createAdapters({
      im: { mode: 'webhook', webhook: { platform, url } },
      signature: SIG,
    })
    const result = await im.send({ to: ['g'], subject: '构建完成', body: '正文内容', format: 'markdown' })
    assert.equal(result.signed, true, `${platform} 回执应标明已签名`)

    const payload = JSON.parse(calls.at(-1).init.body)
    const { subject, content } = webhookMaterial(payload)
    const { body, signature } = extractSignatureBlock(content)
    assert.ok(signature, `${platform} 的正文里应能取出签名块`)

    const verdict = await verifyContent({ to: [], subject, body }, signature, SIG)
    assert.equal(verdict.ok, true, `${platform} 验签应通过：${verdict.reason}`)

    // 改一个字就验不过
    const tampered = await verifyContent({ to: [], subject, body: `${body}！` }, signature, SIG)
    assert.equal(tampered.ok, false, `${platform} 篡改正文后应验不过`)
  }
  console.log('ok  webhook 三平台：签名块落在真实正文里，篡改即刻验不过')
}

async function testNoSignatureLeakage() {
  // 签名块本身绝不能进签名材料，否则收件方永远复现不出来（鸡生蛋）
  const signature = await signContent(REQ, SIG)
  const delivered = appendSignatureBlock(REQ.body, signature, 'text')
  const { body, signature: parsed } = extractSignatureBlock(delivered)
  assert.equal(body, REQ.body, '剥离签名块后应还原出原文')
  assert.deepEqual(parsed, signature, '解析出的签名应与原签名一致')

  // 正文里原本就有类似签名块的文字时，取最后一个块
  const tricky = appendSignatureBlock(
    `${REQ.body}\n\n${appendSignatureBlock('', signature, 'text')}`,
    signature,
    'text',
  )
  const extracted = extractSignatureBlock(tricky)
  assert.ok(extracted.signature, '应能取出签名块')
  console.log('ok  签名块不进签名材料，剥离后精确还原原文')
}

const original = globalThis.fetch
try {
  await testDisabledByDefault()
  await testRoundTrip()
  await testTamperDetection()
  await testExpiry()
  await testHeaderFormat()
  await testPlacement()
  await testHtmlMail()
  await testHttpChannel()
  await testWebhookChannel()
  await testNoSignatureLeakage()
  console.log('\nall signature tests passed')
} finally {
  globalThis.fetch = original
}
