/**
 * 事件通知的单元测试。
 *
 * 覆盖两类风险：
 * 1. **判定错误**——该发的不发（漏报）或不该发的乱发（刷屏）。
 *    发送是不可逆的外部副作用，后者比前者更让人反感。
 * 2. **状态推进错误**——连续失败计数与节流时间戳必须在「不发」时也推进，
 *    否则阈值永远达不到、或一次抖动后永久静默。
 *
 * 全部用注入的假 send 与可控时间源，不发真实请求；`notify.js`
 * 不依赖 Cordis，因此这里不需要构造宿主上下文。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_NOTIFY_CONFIG,
  NOTIFY_EVENTS,
  EventNotifier,
  formatDuration,
  normalizeNotifyConfig,
  parseRecipients,
  planNotify,
  renderEvent,
} from '../src/notifier.js'

/** 构造一个记录调用的假通知器；sent 为发出的请求列表 */
function harness(config, { fail = false } = {}) {
  const sent = []
  const warnings = []
  const logger = { warn: (m) => warnings.push(m), info: () => {} }
  let clock = 1_700_000_000_000
  const notifier = new EventNotifier({
    getConfig: () => normalizeNotifyConfig(config),
    logger,
    now: () => clock,
    send: {
      mail: async (req) => {
        sent.push({ channel: 'mail', ...req })
        if (fail) throw new Error('SMTP 连接失败')
        return { ok: true, detail: 'mail-id' }
      },
      im: async (req) => {
        sent.push({ channel: 'im', ...req })
        if (fail) throw new Error('webhook 400')
        return { ok: true, detail: 'im-id' }
      },
    },
  })
  return {
    notifier,
    sent,
    warnings,
    advance: (ms) => {
      clock += ms
    },
  }
}

/** 全开的事件表，测试里按需关掉某个 */
const ALL_EVENTS = { login: true, heartbeat: true, close: true, failure: true }

test('默认配置关闭通知：默认不产生任何外部副作用', () => {
  const config = normalizeNotifyConfig(DEFAULT_NOTIFY_CONFIG)
  assert.equal(config.enabled, false)
  // 默认值本身也要是「关着」的——Schema 侧另有默认值，这里保持一致
  const { sent } = harness({ enabled: false, events: ALL_EVENTS })
  assert.equal(sent.length, 0)
})

test('normalizeNotifyConfig 兜底缺段与归一化非法值', () => {
  const config = normalizeNotifyConfig(undefined)
  assert.equal(config.enabled, false)
  assert.equal(config.channel, 'mail')
  assert.equal(config.events.heartbeat, false)
  assert.equal(config.events.failure, true)

  // 未知通道回落 mail，而不是拿一个没人认的字符串去发
  assert.equal(normalizeNotifyConfig({ channel: 'carrier-pigeon' }).channel, 'mail')
  // 阈值下限 1：0 会导致「失败 0 次就告警」这种无意义配置
  assert.equal(normalizeNotifyConfig({ failureStreak: 0 }).failureStreak, 1)
  // 负数间隔视作不节流
  assert.equal(normalizeNotifyConfig({ minIntervalSec: -5 }).minIntervalSec, 0)
  // 收件人接受逗号/分号/换行混合，并去空白
  assert.deepEqual(parseRecipients(['a@b.com, c@d.com;e@f.com\n']), ['a@b.com', 'c@d.com', 'e@f.com'])
})

test('总开关关闭时不发送（无论事件是否勾选）', async () => {
  const { notifier, sent } = harness({ enabled: false, events: ALL_EVENTS, minIntervalSec: 0 })
  await notifier.report({ reportType: 'LOGIN', ok: true, identity: {} })
  await notifier.report({ reportType: 'CLOSE', ok: false, message: 'boom' })
  await notifier.test()
  // test() 是显式手动触发，应当无视开关——否则无从验证通道配置
  assert.equal(sent.length, 1)
  assert.equal(sent[0].body.includes('测试通知'), true)
})

test('未勾选的事件不发送，勾选的发送', async () => {
  const { notifier, sent } = harness({
    enabled: true,
    events: { login: true, heartbeat: false, close: false, failure: false },
    minIntervalSec: 0,
    failureStreak: 1,
  })
  await notifier.report({ reportType: 'LOGIN', ok: true, identity: { userName: 'zhangsan' } })
  await notifier.report({ reportType: 'HEARTBEAT', ok: true, identity: {} })
  assert.equal(sent.length, 1)
  assert.match(sent[0].subject, /客户端上线/)
  assert.match(sent[0].body, /zhangsan/)
})

test('上报失败归入 failure 事件并带上失败原因', async () => {
  const { notifier, sent } = harness({
    enabled: true,
    events: { failure: true },
    minIntervalSec: 0,
    failureStreak: 1,
  })
  await notifier.report({ reportType: 'HEARTBEAT', ok: false, message: 'code=40101 鉴权失败' })
  assert.equal(sent.length, 1)
  assert.match(sent[0].subject, /上报失败/)
  assert.match(sent[0].body, /40101/)
  assert.match(sent[0].body, /HEARTBEAT/)
})

test('连续失败未达阈值不发，达到阈值后发一次', async () => {
  const { notifier, sent } = harness({
    enabled: true,
    events: { failure: true },
    minIntervalSec: 0,
    failureStreak: 3,
  })
  await notifier.report({ reportType: 'HEARTBEAT', ok: false, message: 'x' })
  await notifier.report({ reportType: 'HEARTBEAT', ok: false, message: 'x' })
  assert.equal(sent.length, 0, '前两次失败不应惊动人')
  await notifier.report({ reportType: 'HEARTBEAT', ok: false, message: 'x' })
  assert.equal(sent.length, 1, '连续第 3 次失败才告警')
})

test('成功后连续失败计数清零，下次失败重新计阈值', async () => {
  const { notifier, sent } = harness({
    enabled: true,
    events: { failure: true },
    minIntervalSec: 0,
    failureStreak: 2,
  })
  await notifier.report({ reportType: 'HEARTBEAT', ok: false })
  await notifier.report({ reportType: 'HEARTBEAT', ok: false })
  assert.equal(sent.length, 1)
  await notifier.report({ reportType: 'HEARTBEAT', ok: true })
  assert.equal(notifier.failureStreak, 0, '成功后应清零')
  await notifier.report({ reportType: 'HEARTBEAT', ok: false })
  assert.equal(sent.length, 1, '清零后重新累计，单次失败不告警')
})

test('同类事件按 minIntervalSec 节流，不同事件互不影响', async () => {
  const { notifier, sent, advance } = harness({
    enabled: true,
    events: ALL_EVENTS,
    minIntervalSec: 300,
    failureStreak: 1,
  })
  await notifier.report({ reportType: 'HEARTBEAT', ok: true })
  await notifier.report({ reportType: 'HEARTBEAT', ok: true })
  assert.equal(sent.length, 1, '冷却期内的心跳不应重复发')

  // 不同事件有各自的冷却计时
  await notifier.report({ reportType: 'LOGIN', ok: true })
  assert.equal(sent.length, 2)

  advance(301_000)
  await notifier.report({ reportType: 'HEARTBEAT', ok: true })
  assert.equal(sent.length, 3, '超过冷却时间后应重新允许发送')
})

test('minIntervalSec=0 表示不节流', async () => {
  const { notifier, sent } = harness({
    enabled: true,
    events: ALL_EVENTS,
    minIntervalSec: 0,
    failureStreak: 1,
  })
  await notifier.report({ reportType: 'HEARTBEAT', ok: true })
  await notifier.report({ reportType: 'HEARTBEAT', ok: true })
  assert.equal(sent.length, 2)
})

test('通道选择：mail / im / both', async () => {
  for (const [channel, expected] of [
    ['mail', ['mail']],
    ['im', ['im']],
    ['both', ['mail', 'im']],
  ]) {
    const { notifier, sent } = harness({
      enabled: true,
      events: { login: true },
      channel,
      minIntervalSec: 0,
    })
    await notifier.report({ reportType: 'LOGIN', ok: true, identity: {} })
    assert.deepEqual(
      sent.map((item) => item.channel),
      expected,
      `channel=${channel} 应只走 ${expected.join('/')}`,
    )
  }
})

test('收件人留空时不传 to，交由通知插件的默认收件人兜底', async () => {
  const { notifier, sent } = harness({
    enabled: true,
    events: { login: true },
    minIntervalSec: 0,
  })
  await notifier.report({ reportType: 'LOGIN', ok: true })
  assert.equal('to' in sent[0], false, '留空应省略 to 而不是传空数组')
})

test('配置了收件人则按需覆盖', async () => {
  const { notifier, sent } = harness({
    enabled: true,
    events: { login: true },
    minIntervalSec: 0,
    channel: 'both',
    mail: { to: ['ops@example.com'] },
    im: { to: ['ops-group'] },
  })
  await notifier.report({ reportType: 'LOGIN', ok: true })
  assert.deepEqual(sent.find((s) => s.channel === 'mail').to, ['ops@example.com'])
  assert.deepEqual(sent.find((s) => s.channel === 'im').to, ['ops-group'])
})

test('发送实现抛异常只降级为 WARN，不外溢', async () => {
  const { notifier, warnings } = harness(
    { enabled: true, events: { login: true }, minIntervalSec: 0 },
    { fail: true },
  )
  // 不得抛错：通知是旁路，不能把上报主流程或卸载流程带崩
  const verdict = await notifier.report({ reportType: 'LOGIN', ok: true, identity: {} })
  assert.equal(verdict.sent, true)
  assert.ok(
    warnings.some((line) => line.includes('通知发送失败')),
    `应记录一条 WARN，实际：${JSON.stringify(warnings)}`,
  )
})

test('通知服务缺失时不抛错，仅记录 WARN', async () => {
  const warnings = []
  const notifier = new EventNotifier({
    getConfig: () => normalizeNotifyConfig({ enabled: true, events: { login: true } }),
    logger: { warn: (m) => warnings.push(m), info: () => {} },
    // 不注入 send：模拟未安装 dsh-wall-notifier
  })
  await notifier.report({ reportType: 'LOGIN', ok: true })
  assert.ok(warnings.some((line) => line.includes('通知服务不可用')))
})

test('未知上报类型不产生通知', async () => {
  const { notifier, sent } = harness({
    enabled: true,
    events: ALL_EVENTS,
    minIntervalSec: 0,
    failureStreak: 1,
  })
  await notifier.report({ reportType: 'UNKNOWN', ok: true })
  assert.equal(sent.length, 0)
})

test('planNotify 在「不发」时也推进状态（阈值与冷却才可能达成）', () => {
  const config = normalizeNotifyConfig({ enabled: true, events: { failure: true }, failureStreak: 2 })
  const first = planNotify({
    event: 'failure',
    ok: false,
    state: { lastSent: {}, failureStreak: 0 },
    now: 1000,
    config,
  })
  assert.equal(first.send, false)
  assert.equal(first.next.failureStreak, 1, '不发送也必须累加计数')
})

test('renderEvent 渲染主题前缀、身份与在线时长', () => {
  const rendered = renderEvent('close', {
    ok: true,
    reportType: 'CLOSE',
    time: '2026-09-01 09:12:21',
    subjectPrefix: '[DSH]',
    onlineDuration: 3725,
    identity: {
      clientId: 'AA:BB:CC:DD:EE:FF',
      userName: 'zhangsan',
      userId: 'u1001',
      department: '研发中心',
      userIp: '10.0.0.5',
      clientVersion: '0.1.0',
    },
  })
  assert.equal(rendered.subject, '[DSH] 客户端下线 · zhangsan')
  assert.match(rendered.body, /时间：2026-09-01 09:12:21/)
  assert.match(rendered.body, /在线时长：1 小时 2 分 5 秒/)
  assert.match(rendered.body, /AA:BB:CC:DD:EE:FF/)
  assert.match(rendered.body, /10\.0\.0\.5/)
  assert.match(rendered.body, /上报类型：CLOSE/)
})

test('renderEvent 失败时标出失败的报告类型', () => {
  const rendered = renderEvent('failure', { ok: false, reportType: 'LOGIN', message: '请求超时（5000ms）' })
  assert.match(rendered.subject, /上报失败（LOGIN失败）/)
  assert.match(rendered.body, /请求超时/)
})

test('formatDuration 处理 0 / 非法值', () => {
  assert.equal(formatDuration(0), '0 秒')
  assert.equal(formatDuration(59), '59 秒')
  assert.equal(formatDuration(60), '1 分 0 秒')
  assert.equal(formatDuration(undefined), '0 秒')
  assert.equal(formatDuration(-10), '0 秒')
})

test('事件表与 NOTIFY_EVENTS 常量一致', () => {
  // 事件名是配置键、渲染分支与界面勾选三者的公共契约
  assert.deepEqual([...NOTIFY_EVENTS], ['login', 'heartbeat', 'close', 'failure'])
})
