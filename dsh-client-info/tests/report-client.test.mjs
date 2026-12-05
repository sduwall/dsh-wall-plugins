import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import {
  formatTime,
  detectLocalIp,
  detectNetworkIdentity,
  isValidMac,
  createFallbackMac,
  resolveClientId,
  onlineDurationSeconds,
  buildReportPayload,
  truncateExceptionInfo,
  ReportClient,
  REPORT_PATH,
  ERROR_CODE,
  FIELD_LIMITS,
  EXCEPTION_INFO_MAX_BYTES,
} from '../src/report-client.js'

const LOGIN_TIME = new Date('2026-08-20T09:00:00+08:00')
const MAC = 'AA-BB-CC-DD-EE-01'

/** 后端 MacUtils 的等价正则，用于交叉验证客户端实现 */
function backendMacIsValid(mac) {
  if (mac === null || mac === undefined || mac.trim() === '') return false
  return /^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/.test(mac) || /^[0-9A-Fa-f]{12}$/.test(mac)
}

test('formatTime 输出 Asia/Shanghai 的 yyyy-MM-dd HH:mm:ss（对齐后端 @JsonFormat）', () => {
  const text = formatTime(LOGIN_TIME)
  assert.match(text, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  assert.equal(text, '2026-08-20 09:00:00')
  assert.match(formatTime(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
})

test('detectLocalIp 返回合法 IPv4', () => {
  assert.match(detectLocalIp(), /^(\d{1,3}\.){3}\d{1,3}$/)
})

test('detectNetworkIdentity 的 MAC 与 IP 来自同一网卡且格式合法', () => {
  const { mac, ip } = detectNetworkIdentity()
  assert.match(ip, /^(\d{1,3}\.){3}\d{1,3}$/)
  if (mac !== undefined) {
    assert.equal(isValidMac(mac), true)
    assert.equal(backendMacIsValid(mac), true, 'MAC 必须能通过后端 MacUtils 校验')
  }
})

test('isValidMac 与后端 MacUtils 三种格式一致', () => {
  for (const ok of ['AA:BB:CC:DD:EE:FF', 'AA-BB-CC-DD-EE-FF', 'AABBCCDDEEFF', 'aabbccddeeff']) {
    assert.equal(isValidMac(ok), true, `应接受 ${ok}`)
    assert.equal(backendMacIsValid(ok), true)
  }
  // 后端拒绝的形态（旧版本用的 UUID 正是其中之一）
  for (const bad of [
    '',
    'x',
    'not-a-mac',
    'b168d8a4-5b2c-4a52-a604-1d450c6121f6', // UUID：旧实现会被后端 40001 拒绝
    'AA:BB:CC:DD:EE',
    'AA:BB:CC:DD:EE:FF:00',
    'GG:BB:CC:DD:EE:FF',
    'AABBCCDDEEF',
  ]) {
    assert.equal(isValidMac(bad), false, `应拒绝 ${JSON.stringify(bad)}`)
    assert.equal(backendMacIsValid(bad), false)
  }
})

test('createFallbackMac 生成合法且 locally-administered 的 MAC', () => {
  for (let i = 0; i < 20; i++) {
    const mac = createFallbackMac()
    assert.equal(isValidMac(mac), true)
    assert.equal(backendMacIsValid(mac), true)
    const first = parseInt(mac.slice(0, 2), 16)
    assert.equal(first & 0x02, 0x02, 'locally administered 位应置 1')
    assert.equal(first & 0x01, 0, 'unicast 位应为 0')
  }
  assert.notEqual(createFallbackMac(), createFallbackMac())
})

test('onlineDurationSeconds 计算登录至今秒数且不小于 0（后端要求 ≥0）', () => {
  const now = new Date(LOGIN_TIME.getTime() + 65_000)
  assert.equal(onlineDurationSeconds(LOGIN_TIME, now), 65)
  assert.equal(onlineDurationSeconds(LOGIN_TIME, new Date(LOGIN_TIME.getTime() - 1000)), 0)
})

test('buildReportPayload：LOGIN 满足后端必填（clientId/loginTime/reportTime/userIp/clientVersion）', () => {
  const payload = buildReportPayload({
    reportType: 'LOGIN',
    clientId: MAC,
    apiKey: 'ak-1',
    userId: 'u-100',
    userName: '张三',
    department: '研发部',
    tenantId: 't-1',
    userIp: '192.168.1.10',
    clientVersion: '1.2.0',
    loginTime: LOGIN_TIME,
  })
  assert.equal(payload.reportType, 'LOGIN')
  assert.equal(payload.clientId, MAC)
  assert.equal(backendMacIsValid(payload.clientId), true)
  assert.equal(payload.apiKey, 'ak-1')
  assert.equal(payload.userName, '张三')
  assert.equal(payload.userIp, '192.168.1.10')
  assert.equal(payload.clientVersion, '1.2.0')
  assert.equal(payload.loginTime, '2026-08-20 09:00:00')
  assert.match(payload.reportTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
})

test('buildReportPayload：HEARTBEAT 必带 clientVersion，可带 onlineDuration，空字段省略', () => {
  const payload = buildReportPayload({
    reportType: 'HEARTBEAT',
    clientId: MAC,
    clientVersion: '1.2.0',
    loginTime: LOGIN_TIME,
    onlineDuration: 300,
  })
  assert.equal(payload.onlineDuration, 300)
  assert.equal(payload.clientVersion, '1.2.0')
  assert.equal('userName' in payload, false)
  assert.equal('closeTime' in payload, false)
})

test('buildReportPayload：onlineDuration=0 不被空值省略；未给值则整字段省略', () => {
  // 真实回归点：0 是「不上报真实时长」时的显式取值，被空值规则丢掉就变成后端自行计算
  for (const type of ['HEARTBEAT', 'CLOSE']) {
    const payload = buildReportPayload({
      reportType: type,
      clientId: MAC,
      clientVersion: '1.2.0',
      loginTime: LOGIN_TIME,
      closeTime: type === 'CLOSE' ? LOGIN_TIME : undefined,
      onlineDuration: 0,
    })
    assert.equal(payload.onlineDuration, 0, `${type} 的 onlineDuration=0 必须保留`)
  }
  // 后端默认 SERVER 模式自行计算在线时长，字段可选，故不再补 0
  const missing = buildReportPayload({
    reportType: 'HEARTBEAT',
    clientId: MAC,
    clientVersion: '1.2.0',
    loginTime: LOGIN_TIME,
  })
  assert.equal('onlineDuration' in missing, false)
})

test('buildReportPayload：CLOSE 携带 closeTime 与 exceptionInfo', () => {
  const payload = buildReportPayload({
    reportType: 'CLOSE',
    clientId: MAC,
    clientVersion: '1.2.0',
    loginTime: LOGIN_TIME,
    closeTime: new Date('2026-08-20T18:00:00+08:00'),
    onlineDuration: 32400,
    exceptionInfo: 'NullPointerException',
  })
  assert.equal(payload.closeTime, '2026-08-20 18:00:00')
  assert.equal(payload.exceptionInfo, 'NullPointerException')
  assert.equal(payload.onlineDuration, 32400)
})

test('buildReportPayload：超长字段按后端列宽截断', () => {
  const payload = buildReportPayload({
    reportType: 'LOGIN',
    clientId: MAC,
    apiKey: 'k'.repeat(500),
    userId: 'u'.repeat(500),
    userName: 'n'.repeat(500),
    department: 'd'.repeat(500),
    tenantId: 't'.repeat(500),
    clientVersion: 'v'.repeat(500),
    userIp: '192.168.1.10',
    loginTime: LOGIN_TIME,
  })
  assert.equal(payload.apiKey.length, FIELD_LIMITS.apiKey)
  assert.equal(payload.userId.length, FIELD_LIMITS.userId)
  assert.equal(payload.userName.length, FIELD_LIMITS.userName)
  assert.equal(payload.department.length, FIELD_LIMITS.department)
  assert.equal(payload.tenantId.length, FIELD_LIMITS.tenantId)
  assert.equal(payload.clientVersion.length, FIELD_LIMITS.clientVersion)
})

test('truncateExceptionInfo：8KB 以内原样，超出按 UTF-8 字节安全截断', () => {
  assert.equal(truncateExceptionInfo(undefined), undefined)
  assert.equal(truncateExceptionInfo(''), undefined)
  assert.equal(truncateExceptionInfo('boom'), 'boom')

  const long = 'a'.repeat(EXCEPTION_INFO_MAX_BYTES + 100)
  const cut = truncateExceptionInfo(long)
  assert.ok(Buffer.byteLength(cut, 'utf8') <= EXCEPTION_INFO_MAX_BYTES)
  assert.ok(cut.endsWith('...'))

  // 多字节字符不应被切成半个字符（截断后仍是合法 UTF-8）
  const cjk = '中'.repeat(EXCEPTION_INFO_MAX_BYTES)
  const cutCjk = truncateExceptionInfo(cjk)
  assert.ok(Buffer.byteLength(cutCjk, 'utf8') <= EXCEPTION_INFO_MAX_BYTES)
  assert.equal(cutCjk.includes('\uFFFD'), false, '不应出现替换字符，说明未切断多字节字符')
})

test('resolveClientId：优先用探测到的硬件 MAC，不落盘', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-'))
  try {
    const r = await resolveClientId(dir, '', { detectedMac: MAC })
    assert.equal(r.clientId, MAC)
    assert.equal(r.source, 'hardware')
    // 真实 MAC 本身稳定，无需持久化
    await assert.rejects(() => fs.readFile(path.join(dir, 'dsh-client-info.json'), 'utf8'))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('resolveClientId：配置显式指定优先，非法 MAC 会告警但不静默改写', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-'))
  try {
    const ok = await resolveClientId(dir, 'AA:BB:CC:DD:EE:FF', { detectedMac: MAC })
    assert.equal(ok.clientId, 'AA:BB:CC:DD:EE:FF')
    assert.equal(ok.source, 'config')

    const warnings = []
    const bad = await resolveClientId(dir, 'not-a-mac', {
      detectedMac: MAC,
      logger: { warn: (m) => warnings.push(m) },
    })
    assert.equal(bad.clientId, 'not-a-mac', '不静默纠正，便于用户发现配置错误')
    assert.equal(warnings.some((m) => m.includes('不是合法 MAC')), true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('resolveClientId：探测不到 MAC 时生成兜底 MAC 并跨调用复用', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-'))
  try {
    const first = await resolveClientId(dir, '', { detectedMac: undefined })
    assert.equal(first.source, 'fallback')
    assert.equal(isValidMac(first.clientId), true)
    assert.equal(backendMacIsValid(first.clientId), true, '兜底标识也必须通过后端 MAC 校验')

    const second = await resolveClientId(dir, '', { detectedMac: undefined })
    assert.equal(second.clientId, first.clientId, '兜底标识须跨重启稳定')

    // 全零 MAC 属占位值，应触发兜底而不是直接使用
    const zero = await resolveClientId(dir, '', { detectedMac: '00:00:00:00:00:00' })
    assert.equal(zero.clientId, first.clientId)
    assert.equal(zero.source, 'fallback')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('ReportClient：ready 依赖 serverUrl 与共享 token', () => {
  const loginTime = new Date()
  assert.equal(new ReportClient({ serverUrl: '', token: 't', loginTime }).ready, false)
  assert.equal(new ReportClient({ serverUrl: 'http://x', token: '', loginTime }).ready, false)
  assert.equal(new ReportClient({ serverUrl: 'http://x', token: 't', loginTime }).ready, true)
})

test('ReportClient：serverUrl 末尾斜杠不会拼出双斜杠', () => {
  const c = new ReportClient({ serverUrl: 'http://x:8080//', token: 't', loginTime: LOGIN_TIME })
  assert.equal(c.endpoint, `http://x:8080${REPORT_PATH}`)
})

test('ReportClient：使用 Authorization Bearer 而非 X-Api-Key（后端唯一鉴权方式）', async () => {
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, json: async () => ({ code: 0, message: 'success', data: null }) }
  }
  try {
    const client = new ReportClient({
      serverUrl: 'http://localhost:8080',
      token: 'dsh-manager-token-2026',
      identity: { clientId: MAC, apiKey: 'ak-audit', clientVersion: '1.0.0', userIp: '127.0.0.1' },
      loginTime: LOGIN_TIME,
      logger: { warn: () => {}, info: () => {} },
    })
    assert.equal(await client.send('LOGIN'), true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, `http://localhost:8080${REPORT_PATH}`)
    assert.equal(calls[0].init.headers.Authorization, 'Bearer dsh-manager-token-2026')
    assert.equal('X-Api-Key' in calls[0].init.headers, false, '后端不认 X-Api-Key 头')
    // apiKey 应作为请求体审计字段
    const body = JSON.parse(calls[0].init.body)
    assert.equal(body.apiKey, 'ak-audit')
    assert.equal(body.reportType, 'LOGIN')
    assert.equal(client.sessionEstablished, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('ReportClient：40001/40101 不重试，并给出可执行的排查提示', async () => {
  const originalFetch = globalThis.fetch
  for (const code of [ERROR_CODE.PARAM_INVALID, ERROR_CODE.AUTH_FAILED]) {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return { ok: true, status: 200, json: async () => ({ code, message: 'x', data: null }) }
    }
    const warnings = []
    const client = new ReportClient({
      serverUrl: 'http://localhost:8080',
      token: 't',
      identity: { clientId: MAC },
      loginTime: LOGIN_TIME,
      logger: { warn: (m) => warnings.push(m), info: () => {} },
      maxAttempts: 3,
      retryBaseDelay: 0,
    })
    assert.equal(await client.send('LOGIN'), false)
    assert.equal(calls, 1, `code=${code} 不应重试`)
    if (code === ERROR_CODE.AUTH_FAILED) {
      assert.equal(warnings.some((m) => m.includes('security.auth.token')), true)
    }
    if (code === ERROR_CODE.PARAM_INVALID) {
      assert.equal(warnings.some((m) => m.includes('MAC')), true)
    }
  }
  globalThis.fetch = originalFetch
})

test('ReportClient：网络异常与 50001 按指数退避重试', async () => {
  const originalFetch = globalThis.fetch
  try {
    // 前两次失败，第三次成功
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      if (calls < 3) throw new Error('ECONNREFUSED')
      return { ok: true, status: 200, json: async () => ({ code: 0, message: 'success', data: null }) }
    }
    const client = new ReportClient({
      serverUrl: 'http://localhost:8080',
      token: 't',
      identity: { clientId: MAC },
      loginTime: LOGIN_TIME,
      logger: { warn: () => {}, info: () => {} },
      maxAttempts: 3,
      retryBaseDelay: 0,
    })
    assert.equal(await client.send('LOGIN'), true)
    assert.equal(calls, 3)

    // 50001 也重试，耗尽后返回 false
    calls = 0
    globalThis.fetch = async () => {
      calls++
      return { ok: true, status: 200, json: async () => ({ code: 50001, message: 'db', data: null }) }
    }
    const c2 = new ReportClient({
      serverUrl: 'http://localhost:8080',
      token: 't',
      identity: { clientId: MAC },
      loginTime: LOGIN_TIME,
      logger: { warn: () => {}, info: () => {} },
      maxAttempts: 2,
      retryBaseDelay: 0,
    })
    assert.equal(await c2.send('HEARTBEAT', { onlineDuration: 1 }), false)
    assert.equal(calls, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('ReportClient：HEARTBEAT 遇 40401 会补发 LOGIN 重建会话后重试', async () => {
  const originalFetch = globalThis.fetch
  try {
    const seen = []
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body)
      seen.push(body.reportType)
      // 第一次 HEARTBEAT 报 40401，LOGIN 成功，之后 HEARTBEAT 成功
      if (body.reportType === 'HEARTBEAT' && seen.filter((t) => t === 'HEARTBEAT').length === 1) {
        return { ok: true, status: 200, json: async () => ({ code: 40401, message: '会话不存在', data: null }) }
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, message: 'success', data: null }) }
    }
    const client = new ReportClient({
      serverUrl: 'http://localhost:8080',
      token: 't',
      identity: { clientId: MAC, clientVersion: '1.0.0', userIp: '127.0.0.1' },
      loginTime: LOGIN_TIME,
      logger: { warn: () => {}, info: () => {} },
      retryBaseDelay: 0,
    })
    assert.equal(await client.send('HEARTBEAT', { onlineDuration: 10 }), true)
    assert.deepEqual(seen, ['HEARTBEAT', 'LOGIN', 'HEARTBEAT'])
    assert.equal(client.sessionEstablished, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('ReportClient：LOGIN 自身遇 40401 不递归补发（避免死循环）', async () => {
  const originalFetch = globalThis.fetch
  try {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return { ok: true, status: 200, json: async () => ({ code: 40401, message: 'x', data: null }) }
    }
    const client = new ReportClient({
      serverUrl: 'http://localhost:8080',
      token: 't',
      identity: { clientId: MAC },
      loginTime: LOGIN_TIME,
      logger: { warn: () => {}, info: () => {} },
      maxAttempts: 2,
      retryBaseDelay: 0,
    })
    assert.equal(await client.send('LOGIN'), false)
    assert.ok(calls <= 2, `LOGIN 不应因 40401 递归补发，实际请求 ${calls} 次`)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('ReportClient：HTTP 非 2xx 视为可重试（后端业务失败一律 200）', async () => {
  const originalFetch = globalThis.fetch
  try {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return { ok: false, status: 502, statusText: 'Bad Gateway', json: async () => null }
    }
    const client = new ReportClient({
      serverUrl: 'http://localhost:8080',
      token: 't',
      identity: { clientId: MAC },
      loginTime: LOGIN_TIME,
      logger: { warn: () => {}, info: () => {} },
      maxAttempts: 2,
      retryBaseDelay: 0,
    })
    assert.equal(await client.send('LOGIN'), false)
    assert.equal(calls, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('ReportClient：请求超时被中止并计为可重试失败', async () => {
  const originalFetch = globalThis.fetch
  try {
    let calls = 0
    globalThis.fetch = async (url, init) => {
      calls++
      // 模拟挂起直到 AbortSignal 触发
      return await new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted')
          err.name = 'AbortError'
          reject(err)
        })
      })
    }
    const warnings = []
    const client = new ReportClient({
      serverUrl: 'http://localhost:8080',
      token: 't',
      identity: { clientId: MAC },
      loginTime: LOGIN_TIME,
      logger: { warn: (m) => warnings.push(m), info: () => {} },
      requestTimeout: 50,
      maxAttempts: 2,
      retryBaseDelay: 0,
    })
    assert.equal(await client.send('LOGIN'), false)
    assert.equal(calls, 2)
    assert.equal(warnings.some((m) => m.includes('超时')), true)
  } finally {
    globalThis.fetch = originalFetch
  }
})
