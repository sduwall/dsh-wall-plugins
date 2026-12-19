import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import * as plugin from '../src/index.js'
import { MemorySettings } from './helpers/memory-settings.mjs'

/**
 * 关掉「与 Wall Harness Desk 客户端互斥」检测：本机若真的装了客户端且开着会话上报，
 * 插件会按设计暂停上报，让冒烟测试变成环境依赖。互斥逻辑本身由
 * `tests/desk-coexist.test.mjs` 与渲染用例覆盖，这里只测上报生命周期。
 */
process.env.DSH_CLIENT_INFO_DESK_GUARD = 'off'

/**
 * 用真实 Config schema 校验输入，但返回解包后的普通对象。
 * 0.1.7+/0.2.x 的 Config 字段是 volatile 包装；cordis 在 root.plugin() 时会
 * 再校验一次，包装对象通不过校验，所以测试侧要先解包再交给宿主。
 */
function plainConfig(input) {
  const unwrap = (v) => {
    if (v !== null && typeof v === 'object' && typeof v.get === 'function') return unwrap(v.get())
    if (Array.isArray(v)) return v.map(unwrap)
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, unwrap(val)]))
    }
    return v
  }
  return unwrap(plugin.Config(input))
}

/**
 * 桩 OIDC 配置段：指向模拟后端（它同时充当桩 IdP）。
 * 直登凭据在桩端点不校验，仅用于让 OidcSession 走完整直登/兑换流程。
 */
function mockOidc(port) {
  return {
    oidc: {
      issuer: `http://127.0.0.1:${port}`,
      clientId: 'wall-harness-desk',
      username: 'deskuser',
      password: 'mock-password',
    },
  }
}
import { REPORT_PATH, isValidMac, detectNetworkIdentity } from '../src/report-client.js'

/**
 * 生命周期冒烟测试：在**真实 Cordis 上下文**中驱动插件，验证
 * LOGIN →（心跳）→ CLOSE 三段式上报与 dsh-manager 后端约定一致。
 *
 * 用真实 Context（而非手写 mock ctx）是刻意的：手写 mock 会凭空提供
 * `ctx.baseDir`、`ctx.setInterval` 等 DSH 运行时并不暴露的属性，从而掩盖
 * 「插件在真实运行时直接加载失败」这类致命缺陷。真实 Context 会像 DSH 一样
 * 对未声明 inject 的服务访问抛错。
 */

const TOKEN = 'mock-access-token'

/**
 * 把 Config 里的 volatile 包装还原成普通值。
 * 0.1.7+/0.2.x 的 Config 字段是 `{ get }` 冻结对象，断言前需解包；
 * 插件自身在 source() 里也做了同样的事。
 */
function unwrap(node) {
  if (node !== null && typeof node === 'object' && typeof node.get === 'function') {
    return unwrap(node.get())
  }
  if (Array.isArray(node)) return node.map(unwrap)
  if (node !== null && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, unwrap(value)]))
  }
  return node
}

/**
 * 起一个模拟 dsh-manager 后端的 mock 服务端。
 * 复刻后端关键行为：校验 Bearer token（失败 40101）、校验 clientId 为 MAC（失败 40001）、
 * 业务结果一律 HTTP 200 + { code, message, data }。
 */
async function startMockServer(options = {}) {
  const { requireSession = false } = options
  const requests = []
  const sessions = new Set()
  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`
    // 桩 OIDC discovery（与 dsh-oidc-sso 同构，供 OidcSession 拉取端点）
    if (req.method === 'GET' && req.url.includes('openid-configuration')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(
        JSON.stringify({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          userinfo_endpoint: `${base}/userinfo`,
        }),
      )
    }
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      // 桩 OIDC 授权码直登：返回一次性授权码
      if (req.url.includes('/password_login')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ code: 'mock-code-1', state: 'x' }))
      }
      // 桩 OIDC token 端点：授权码兑换 / refresh_token 轮换都返回固定 access_token
      if (req.url.includes('/token')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ access_token: TOKEN, refresh_token: 'rt-mock', expires_in: 3600, token_type: 'Bearer' }))
      }
      const parsed = JSON.parse(body)
      requests.push({ url: req.url, headers: req.headers, body: parsed })
      const reply = (code, message) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code, message, data: null }))
      }
      // 鉴权：Authorization: Bearer <OIDC access_token>（后端 OidcTokenVerifier RS256/JWKS 验签）
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return reply(40101, '鉴权失败')
      // 公共校验：clientId 必须是合法 MAC（后端 MacUtils）
      if (!isValidMac(parsed.clientId)) return reply(40001, 'clientId 必须为合法 MAC 地址')
      if (!parsed.loginTime || !parsed.reportTime) return reply(40001, 'loginTime/reportTime 不能为空')
      // onlineDuration 可选（默认 SERVER 模式服务端自算），但为负一律 40001
      if (parsed.onlineDuration !== undefined && parsed.onlineDuration < 0) {
        return reply(40001, 'onlineDuration 不能为负')
      }
      // 类型特定校验
      const key = `${parsed.clientId}#${parsed.loginTime}`
      if (parsed.reportType === 'LOGIN') {
        if (!parsed.userIp) return reply(40001, 'LOGIN 上报 userIp 不能为空')
        if (!parsed.clientVersion) return reply(40001, 'LOGIN 上报 clientVersion 不能为空')
        sessions.add(key)
      }
      if (parsed.reportType === 'HEARTBEAT') {
        if (!parsed.clientVersion) return reply(40001, 'HEARTBEAT clientVersion 不能为空')
        // 模拟关闭 tolerant-heartbeat-before-login 的后端
        if (requireSession && !sessions.has(key)) return reply(40401, '会话不存在')
      }
      if (parsed.reportType === 'CLOSE') {
        if (!parsed.closeTime) return reply(40001, 'CLOSE closeTime 不能为空')
        if (requireSession && !sessions.has(key)) return reply(40401, '会话不存在')
      }
      reply(0, 'success')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { requests, server, port: server.address().port }
}

/**
 * 构造一个与 dsh boot() 等价的根上下文：provide dshHomePath 服务 + 挂载 timer 插件。
 * @param {string} [home] 覆盖 Harness home 的目录（用于隔离 clientId 落盘）
 */
async function createRoot(home) {
  const root = new Context()
  root.provide('dshHomePath', home ? (...segments) => path.join(home, ...segments) : dshHomePath)
  await root.plugin(Timer)
  return root
}

test('插件在真实 Cordis 上下文中激活上报 LOGIN，卸载上报 CLOSE', async () => {
  const { requests, server, port } = await startMockServer()
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-lc-'))
  const root = await createRoot(home)

  try {
    // Schema 校验默认值
    const config = plainConfig({
      serverUrl: `http://127.0.0.1:${port}`,
      ...mockOidc(port),
      apiKey: 'ak-smoke',
    })
    // 0.1.7+/0.2.x 的 Config 字段是 volatile 包装，断言前先解包
    const plain = (v) => (v && typeof v.get === 'function' ? v.get() : v)
    assert.equal(plain(config.enabled), true)
    assert.equal(plain(config.heartbeatInterval), 300)
    assert.equal(plain(config.maxAttempts), 3)
    assert.equal(plain(config.reportOnClose), true)

    // 激活插件 → LOGIN。fiber 必须真正 ACTIVE，而不是 FAILED。
    const fiber = await root.plugin(plugin, config)
    await waitFor(() => requests.length >= 1)
    assert.equal(fiber._error, undefined, `插件加载失败：${fiber._error?.message}`)

    const login = requests[0]
    assert.equal(login.url, REPORT_PATH)
    // 鉴权走 Authorization Bearer，apiKey 只在请求体里做审计
    assert.equal(login.headers.authorization, `Bearer ${TOKEN}`)
    assert.equal(login.headers['x-api-key'], undefined)
    assert.equal(login.body.apiKey, 'ak-smoke')
    assert.equal(login.body.reportType, 'LOGIN')
    assert.match(login.body.loginTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    assert.ok(login.body.userIp)
    assert.ok(login.body.clientVersion, 'LOGIN 必须携带 clientVersion')
    // clientId 必须是 MAC（后端强校验），而不是 UUID
    assert.equal(isValidMac(login.body.clientId), true, `clientId 不是合法 MAC：${login.body.clientId}`)

    // 本机能探测到真实 MAC 时应直接使用它，且不写状态文件
    const detected = detectNetworkIdentity()
    if (detected.mac) {
      assert.equal(login.body.clientId, detected.mac)
      await assert.rejects(
        () => fs.readFile(path.join(home, 'dsh-client-info.json'), 'utf8'),
        '探测到真实 MAC 时不应落盘',
      )
    }

    // 卸载插件 → CLOSE（携带 closeTime/onlineDuration）
    await fiber.dispose()
    const close = requests[requests.length - 1]
    assert.equal(close.body.reportType, 'CLOSE')
    assert.equal(close.body.clientId, login.body.clientId)
    assert.match(close.body.closeTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    assert.equal(typeof close.body.onlineDuration, 'number')
    assert.ok(close.body.onlineDuration >= 0)
  } finally {
    await root.fiber.dispose()
    server.close()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('心跳按 heartbeatInterval 周期上报 HEARTBEAT 且被后端接受', async () => {
  const { requests, server, port } = await startMockServer()
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-hb-'))
  const root = await createRoot(home)

  try {
    // heartbeatInterval 的 Schema 下限是 10 秒，等待真实心跳会让测试过慢。
    // 这里挂载同一个 apply/inject，但不带 Config Schema，从而只绕过校验、
    // 仍在真实 Cordis fiber 与真实 inject 守卫下运行。
    const config = {
      ...plainConfig({ serverUrl: `http://127.0.0.1:${port}`, ...mockOidc(port), apiKey: 'ak-hb' }),
      heartbeatInterval: 0.05,
    }
    const fiber = await root.plugin(
      { name: plugin.name, inject: plugin.inject, apply: plugin.apply },
      config,
    )

    await waitFor(() => requests.filter((r) => r.body.reportType === 'HEARTBEAT').length >= 2)
    const beats = requests.filter((r) => r.body.reportType === 'HEARTBEAT')
    assert.equal(typeof beats[0].body.onlineDuration, 'number')
    assert.ok(beats[0].body.onlineDuration >= 0)
    assert.ok(beats[0].body.clientVersion, 'HEARTBEAT 必须携带 clientVersion')
    assert.equal(beats[0].body.clientId, requests[0].body.clientId)

    // 卸载后定时器随 fiber 释放，不再产生新的心跳
    await fiber.dispose()
    const settled = requests.length
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(requests.length, settled, '卸载后仍在上报，定时器未随 fiber 释放')
  } finally {
    await root.fiber.dispose()
    server.close()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('reportOnlineDuration=false 时在线时长固定上报 0', async () => {
  const { requests, server, port } = await startMockServer()
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-dur-'))
  const root = await createRoot(home)

  try {
    const config = {
      ...plainConfig({
        serverUrl: `http://127.0.0.1:${port}`,
        ...mockOidc(port),
        reportOnlineDuration: false,
      }),
      heartbeatInterval: 0.05,
    }
    const fiber = await root.plugin(
      { name: plugin.name, inject: plugin.inject, apply: plugin.apply },
      config,
    )

    await waitFor(() => requests.filter((r) => r.body.reportType === 'HEARTBEAT').length >= 1)
    const beat = requests.find((r) => r.body.reportType === 'HEARTBEAT')
    assert.equal(beat.body.onlineDuration, 0, '关闭开关后心跳应上报 0')

    // 等一小段时间保证真实时长已 >0，再卸载验证 CLOSE 也是 0
    await new Promise((resolve) => setTimeout(resolve, 1100))
    await fiber.dispose()
    const close = requests[requests.length - 1]
    assert.equal(close.body.reportType, 'CLOSE')
    assert.equal(close.body.onlineDuration, 0, '关闭开关后 CLOSE 应上报 0')
  } finally {
    await root.fiber.dispose()
    server.close()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('后端关闭心跳补建时，心跳遇 40401 会自愈（补发 LOGIN 后重试）', async () => {
  // requireSession=true 模拟 tolerant-heartbeat-before-login=false 的后端
  const { requests, server, port } = await startMockServer({ requireSession: true })
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-recover-'))
  const root = await createRoot(home)

  try {
    const config = {
      ...plainConfig({ serverUrl: `http://127.0.0.1:${port}`, ...mockOidc(port) }),
      heartbeatInterval: 0.05,
    }
    const fiber = await root.plugin(
      { name: plugin.name, inject: plugin.inject, apply: plugin.apply },
      config,
    )
    // 心跳应最终被接受（首个心跳可能先于 LOGIN 落地而触发 40401 自愈路径）
    await waitFor(() => requests.filter((r) => r.body.reportType === 'HEARTBEAT').length >= 2)
    await fiber.dispose()

    const close = requests[requests.length - 1]
    assert.equal(close.body.reportType, 'CLOSE', 'CLOSE 应在会话已建立后成功上报')
  } finally {
    await root.fiber.dispose()
    server.close()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('缺失 serverUrl/OIDC 凭据时插件正常加载但跳过上报', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-lc2-'))
  const root = await createRoot(home)
  try {
    // 只配 serverUrl 不配 OIDC 凭据也应跳过（否则必然 40101）
    const fiber = await root.plugin(plugin, plainConfig({ enabled: true, serverUrl: 'http://127.0.0.1:1' }))
    assert.equal(fiber._error, undefined)
    await fiber.dispose()

    const fiber2 = await root.plugin(plugin, plainConfig({ enabled: true }))
    assert.equal(fiber2._error, undefined)
    await fiber2.dispose()
  } finally {
    await root.fiber.dispose()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('enabled=false 时插件不上报且可正常卸载', async () => {
  const root = await createRoot()
  try {
    const fiber = await root.plugin(plugin, plainConfig({
      enabled: false,
      serverUrl: 'http://127.0.0.1:1',
    }))
    assert.equal(fiber._error, undefined)
    await fiber.dispose()
  } finally {
    await root.fiber.dispose()
  }
})

test('dshHomePath 服务缺失时插件仍能加载（回退 ~/.dsh 之外不崩溃）', async () => {
  // 不 provide dshHomePath，模拟非 DSH 宿主 / 早期启动阶段
  const root = new Context()
  await root.plugin(Timer)
  try {
    const fiber = await root.plugin(plugin, plainConfig({ enabled: true }))
    assert.equal(fiber._error, undefined, `缺失 dshHomePath 时加载失败：${fiber._error?.message}`)
    await fiber.dispose()
  } finally {
    await root.fiber.dispose()
  }
})

test('服务端不可达时插件不阻塞激活与卸载（启动不被拖慢）', async () => {
  const root = await createRoot()
  try {
    // 192.0.2.0/24 是 TEST-NET-1，保证不可路由
    const config = plainConfig({
      serverUrl: 'http://192.0.2.1:9',
      requestTimeout: 300,
      maxAttempts: 2,
      retryBaseDelay: 0,
    })
    const started = Date.now()
    const fiber = await root.plugin(plugin, config)
    const activateCost = Date.now() - started
    assert.equal(fiber._error, undefined)
    // LOGIN 未被 await，激活应几乎立即返回，而不是等满超时 × 重试
    assert.ok(activateCost < 250, `激活耗时 ${activateCost}ms，疑似阻塞在 LOGIN 上报`)
    await fiber.dispose()
  } finally {
    await root.fiber.dispose()
  }
})

/**
 * 构造一个假的 dsh-wall-notifier 服务。
 *
 * 用「假服务」而不是加载真实插件：`provide` 是 Cordis 里插件间通信的唯一
 * 通道，本测试要验证的正是这条通道接对了（服务名、调用签名、事件时机），
 * 与 notifier 内部怎么发信无关。
 */
function fakeNotifier(sink) {
  return {
    sendMail: async (req) => {
      sink.mail.push(req)
      return { ok: true, detail: 'mail-id' }
    },
    sendMessage: async (req) => {
      sink.im.push(req)
      return { ok: true, detail: 'im-id' }
    },
  }
}

test('接入 dsh-wall-notifier 后，下线事件按配置发出邮件', async () => {
  const { requests, server, port } = await startMockServer()
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-nt-'))
  const root = await createRoot(home)
  const sink = { mail: [], im: [] }
  root.provide('dshWallNotifier', fakeNotifier(sink))

  try {
    const fiber = await root.plugin(
      plugin,
      plainConfig({
        serverUrl: `http://127.0.0.1:${port}`,
        ...mockOidc(port),
        userName: 'zhangsan',
        notify: {
          enabled: true,
          events: { login: false, heartbeat: false, close: true, failure: false },
          channel: 'mail',
          minIntervalSec: 0,
        },
      }),
    )
    await waitFor(() => requests.some((r) => r.body.reportType === 'LOGIN'))
    // 卸载前不应有通知：login 事件没勾，且会话还没结束
    assert.equal(sink.mail.length, 0)

    await fiber.dispose()
    assert.equal(sink.mail.length, 1, 'CLOSE 应触发一次下线通知')
    assert.match(sink.mail[0].subject, /客户端下线/)
    assert.match(sink.mail[0].body, /zhangsan/)
    assert.equal(sink.im.length, 0, 'channel=mail 时不应走消息通道')
  } finally {
    await root.fiber.dispose()
    server.close()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('上报失败触发 failure 通知并带上失败原因', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-nf-'))
  const root = await createRoot(home)
  const sink = { mail: [], im: [] }
  root.provide('dshWallNotifier', fakeNotifier(sink))

  try {
    // 192.0.2.0/24 是 TEST-NET-1，保证不可路由
    const fiber = await root.plugin(
      plugin,
      plainConfig({
        serverUrl: 'http://192.0.2.1:9',
        requestTimeout: 300,
        maxAttempts: 1,
        retryBaseDelay: 0,
        notify: {
          enabled: true,
          events: { login: false, heartbeat: false, close: false, failure: true },
          failureStreak: 1,
          minIntervalSec: 0,
        },
      }),
    )
    await waitFor(() => sink.mail.length >= 1)
    assert.match(sink.mail[0].subject, /上报失败/)
    assert.match(sink.mail[0].body, /LOGIN/)
    await fiber.dispose()
  } finally {
    await root.fiber.dispose()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('未安装 dsh-wall-notifier 时插件照常上报（通知降级为跳过）', async () => {
  const { requests, server, port } = await startMockServer()
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-nn-'))
  const root = await createRoot(home)
  // 故意不 provide dshWallNotifier
  try {
    const fiber = await root.plugin(
      plugin,
      plainConfig({
        serverUrl: `http://127.0.0.1:${port}`,
        ...mockOidc(port),
        notify: { enabled: true, events: { login: true, close: true }, minIntervalSec: 0 },
      }),
    )
    await waitFor(() => requests.some((r) => r.body.reportType === 'LOGIN'))
    await fiber.dispose()
    // 上报链路不受影响：LOGIN 与 CLOSE 都照常到达
    assert.equal(requests[0].body.reportType, 'LOGIN')
    assert.equal(requests[requests.length - 1].body.reportType, 'CLOSE')
  } finally {
    await root.fiber.dispose()
    server.close()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('notify.enabled=false 时不产生任何通知', async () => {
  const { requests, server, port } = await startMockServer()
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-noff-'))
  const root = await createRoot(home)
  const sink = { mail: [], im: [] }
  root.provide('dshWallNotifier', fakeNotifier(sink))

  try {
    const fiber = await root.plugin(
      plugin,
      plainConfig({
        serverUrl: `http://127.0.0.1:${port}`,
        ...mockOidc(port),
        // 默认值：enabled=false，事件全勾也应当一条不发
        notify: { events: { login: true, heartbeat: true, close: true, failure: true } },
      }),
    )
    await waitFor(() => requests.some((r) => r.body.reportType === 'LOGIN'))
    await fiber.dispose()
    assert.equal(sink.mail.length, 0, '总开关关闭时不应发出任何通知')
    assert.equal(sink.im.length, 0)
  } finally {
    await root.fiber.dispose()
    server.close()
    await fs.rm(home, { recursive: true, force: true })
  }
})

/** 轮询等待条件成立 */
function waitFor(predicate, timeout = 5000) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve()
      if (Date.now() - start > timeout) return reject(new Error('waitFor 超时'))
      setTimeout(tick, 20)
    }
    tick()
  })
}

/**
 * 打开一条到 presence SSE 路由的连接，复刻「打开一个 DSH 页面窗口」。
 * 返回的 destroy() 模拟用户关掉该标签页——浏览器销毁 EventSource，
 * 宿主侧响应流 close 由 TCP 层触发，进而驱动窗口关闭的上报。
 */
function openSse(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/dsh-client-info/presence' }, (res) => {
      res.on('data', () => {})
      resolve({ req, res, destroy: () => res.destroy() })
    })
    req.on('error', reject)
  })
}

/**
 * 内存版 settings 服务：复刻 0.2.x `SettingsForms` 的鸭子类型接口
 * （describe / mutate / update / writable / configure），见
 * `tests/helpers/memory-settings.mjs`。写入会经 `fiber.update()` 把新配置推回插件
 * 并广播 `loader/volatile-update`，与真实 loader 的行为一致。
 */
const MemorySettingsProvider = MemorySettings

/** 构造带 settings 服务的根上下文 */
async function createRootWithSettings(home, doc) {
  const root = new Context()
  root.provide('dshHomePath', home ? (...segments) => path.join(home, ...segments) : dshHomePath)
  await root.plugin(Timer)
  await root.plugin(MemorySettings, { doc, schemas: { 'dsh-client-info': plugin.Config } })
  return root
}

test('serverUrl/OIDC 凭据可在运行时通过 settings 修改并即时生效（无需重启）', async () => {
  const { requests, server, port } = await startMockServer()
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-set-'))
  // 出厂惰性：组合层不带 serverUrl/OIDC 凭据，启动后不上报
  const root = await createRootWithSettings(home, {})

  try {
    const fiber = await root.plugin(
      { name: plugin.name, inject: plugin.inject, apply: plugin.apply },
      plainConfig({}),
    )
    assert.equal(fiber._error, undefined, `插件加载失败：${fiber._error?.message}`)
    // 未配置 → 不产生任何请求
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(requests.length, 0, '未配置 serverUrl/OIDC 凭据时不应上报')

    // 用户在 settings 中填入服务端地址与 OIDC 凭据 → 应立即建立会话
    await root.settings.update('dsh-client-info', {
      serverUrl: `http://127.0.0.1:${port}`,
      ...mockOidc(port),
      heartbeatInterval: 10,
    })
    await waitFor(() => requests.some((r) => r.body.reportType === 'LOGIN'))
    const login = requests.find((r) => r.body.reportType === 'LOGIN')
    assert.equal(login.headers.authorization, `Bearer ${TOKEN}`)
    assert.equal(isValidMac(login.body.clientId), true)

    await fiber.dispose()
    const close = requests[requests.length - 1]
    assert.equal(close.body.reportType, 'CLOSE')
  } finally {
    await root.fiber.dispose()
    server.close()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('切换 serverUrl 会先 CLOSE 旧会话再 LOGIN 新会话', async () => {
  const a = await startMockServer()
  const b = await startMockServer()
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-switch-'))
  const root = await createRootWithSettings(home, {
    'dsh-client-info': { serverUrl: `http://127.0.0.1:${a.port}`, ...mockOidc(a.port) },
  })

  try {
    const fiber = await root.plugin(
      { name: plugin.name, inject: plugin.inject, apply: plugin.apply },
      plainConfig({}),
    )
    await waitFor(() => a.requests.some((r) => r.body.reportType === 'LOGIN'))

    // 换后端地址：旧会话应收到 CLOSE，新后端应收到 LOGIN
    await root.settings.update('dsh-client-info', { serverUrl: `http://127.0.0.1:${b.port}` })
    await waitFor(() => a.requests.some((r) => r.body.reportType === 'CLOSE'))
    await waitFor(() => b.requests.some((r) => r.body.reportType === 'LOGIN'))

    await fiber.dispose()
    assert.equal(b.requests[b.requests.length - 1].body.reportType, 'CLOSE')
  } finally {
    await root.fiber.dispose()
    a.server.close()
    b.server.close()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('仅改用户信息时热更新生效且不制造新会话', async () => {
  const { requests, server, port } = await startMockServer()
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-hot-'))
  const root = await createRootWithSettings(home, {
    'dsh-client-info': { serverUrl: `http://127.0.0.1:${port}`, ...mockOidc(port), heartbeatInterval: 10 },
  })

  try {
    const fiber = await root.plugin(
      { name: plugin.name, inject: plugin.inject, apply: plugin.apply },
      plainConfig({}),
    )
    await waitFor(() => requests.some((r) => r.body.reportType === 'LOGIN'))
    const loginTime = requests.find((r) => r.body.reportType === 'LOGIN').body.loginTime

    // 改用户名：不应产生 CLOSE/新 LOGIN，只影响后续上报内容
    await root.settings.update('dsh-client-info', { userName: '李四', department: '测试部' })
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(requests.filter((r) => r.body.reportType === 'LOGIN').length, 1, '不应重建会话')
    assert.equal(requests.some((r) => r.body.reportType === 'CLOSE'), false)

    await fiber.dispose()
    const close = requests[requests.length - 1]
    assert.equal(close.body.reportType, 'CLOSE')
    // 会话未重建：loginTime 保持一致；同时携带热更新后的用户信息
    assert.equal(close.body.loginTime, loginTime)
    assert.equal(close.body.userName, '李四')
    assert.equal(close.body.department, '测试部')
  } finally {
    await root.fiber.dispose()
    server.close()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('settings 中 enabled=false 可在运行时停止上报', async () => {
  const { requests, server, port } = await startMockServer()
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-off-'))
  const root = await createRootWithSettings(home, {
    'dsh-client-info': { serverUrl: `http://127.0.0.1:${port}`, ...mockOidc(port), heartbeatInterval: 10 },
  })

  try {
    const fiber = await root.plugin(
      { name: plugin.name, inject: plugin.inject, apply: plugin.apply },
      plainConfig({}),
    )
    await waitFor(() => requests.some((r) => r.body.reportType === 'LOGIN'))

    // 运行时关闭：应上报 CLOSE 并停止后续上报
    await root.settings.update('dsh-client-info', { enabled: false })
    await waitFor(() => requests.some((r) => r.body.reportType === 'CLOSE'))
    const settled = requests.length
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(requests.length, settled, '关闭后不应再有上报')

    await fiber.dispose()
  } finally {
    await root.fiber.dispose()
    server.close()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('settings 拒绝非法值（Schema 约束在用户层同样生效）', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-invalid-'))
  const root = await createRootWithSettings(home, {})
  try {
    const fiber = await root.plugin(
      { name: plugin.name, inject: plugin.inject, apply: plugin.apply },
      plainConfig({}),
    )
    // heartbeatInterval 下限为 10，用户写 1 应被拒绝而不是静默接受
    await assert.rejects(() => root.settings.update('dsh-client-info', { heartbeatInterval: 1 }))
    assert.equal(fiber._error, undefined, '非法配置不应把插件带崩')
    await fiber.dispose()
  } finally {
    await root.fiber.dispose()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('window 模式：打开页面窗口触发 LOGIN，关闭页面触发 CLOSE（不再依赖进程退出）', async () => {
  const { requests, server, port } = await startMockServer()
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-win-'))
  const root = new Context()
  root.provide('dshHomePath', (...segments) => path.join(home, ...segments))
  await root.plugin(Timer)
  await root.plugin(MemorySettings, {
    doc: {
      'dsh-client-info': {
        serverUrl: `http://127.0.0.1:${port}`,
        ...mockOidc(port),
        sessionScope: 'window',
        windowGraceSec: 1,
      },
    },
    schemas: { 'dsh-client-info': plugin.Config },
  })
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 })

  try {
    const fiber = await root.plugin(
      { name: plugin.name, inject: plugin.inject, apply: plugin.apply },
      plainConfig({}),
    )
    // 初始无页面窗口：window 模式下不应立即上报（等页面打开）
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(requests.length, 0, 'window 模式无页面时不应上报')

    // 模拟打开一个 DSH 页面窗口 → 建立 SSE 长连接
    const sse = await openSse(root.webServer.port)
    await waitFor(() => requests.some((r) => r.body.reportType === 'LOGIN'))
    const login = requests.find((r) => r.body.reportType === 'LOGIN')
    assert.equal(login.body.reportType, 'LOGIN')

    // 关闭页面 → 浏览器销毁 EventSource → 宿主 SSE 响应流 close →
    // 宽限期内判定离线 → 停会话并上报 CLOSE
    sse.res.destroy()
    await waitFor(() => requests.some((r) => r.body.reportType === 'CLOSE'))
    const close = requests.find((r) => r.body.reportType === 'CLOSE')
    assert.equal(close.body.clientId, login.body.clientId, 'CLOSE 应与 LOGIN 同一会话')
    assert.match(close.body.closeTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)

    await fiber.dispose()
  } finally {
    await root.fiber.dispose()
    server.close()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('window 模式：刷新页面（关闭后 1 秒内重开）不误判离线、不产生 CLOSE', async () => {
  const { requests, server, port } = await startMockServer()
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-client-info-winref-'))
  const root = new Context()
  root.provide('dshHomePath', (...segments) => path.join(home, ...segments))
  await root.plugin(Timer)
  await root.plugin(MemorySettings, {
    doc: {
      'dsh-client-info': {
        serverUrl: `http://127.0.0.1:${port}`,
        ...mockOidc(port),
        sessionScope: 'window',
        windowGraceSec: 2,
      },
    },
    schemas: { 'dsh-client-info': plugin.Config },
  })
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 })

  try {
    const fiber = await root.plugin(
      { name: plugin.name, inject: plugin.inject, apply: plugin.apply },
      plainConfig({}),
    )
    const sse1 = await openSse(root.webServer.port)
    await waitFor(() => requests.some((r) => r.body.reportType === 'LOGIN'))

    // 刷新：关掉旧连接、立刻开一条新的，落在宽限期内
    sse1.res.destroy()
    const sse2 = await openSse(root.webServer.port)
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(
      requests.filter((r) => r.body.reportType === 'CLOSE').length,
      0,
      '宽限期内重开页面不应误判离线、不应产生 CLOSE',
    )

    // 真正关闭：宽限期内无新连接 → 判定离线 → CLOSE
    sse2.res.destroy()
    await waitFor(() => requests.some((r) => r.body.reportType === 'CLOSE'))
    await fiber.dispose()
  } finally {
    await root.fiber.dispose()
    server.close()
    await fs.rm(home, { recursive: true, force: true })
  }
})
