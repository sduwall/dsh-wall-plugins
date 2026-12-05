/**
 * 配置桥路由测试：验证凭据脱敏、来源限制、ops 白名单与修订冲突处理。
 *
 * 这些是「界面能改配置」这条链路上真正容易出事的地方：
 * 凭据回传、非本机写入、越权路径、脏写覆盖。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import Schema from '@deepseek-ai/schemastery'
import { Context } from '@deepseek-ai/cordis'
import { SettingsProvider } from '@deepseek-ai/dsh-settings'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { registerBridgeRoutes, BRIDGE_PREFIX, isLoopbackRequest, toWireView } from '../src/settings-bridge.js'

/**
 * 与插件一致的最小 Schema（含两个 secret 字段）。
 *
 * secret 一律 `.default(undefined)`：`redactSecrets` 按 `value !== undefined`
 * 判定「是否已配置」，而 schemastery 的 string 若给了 `''` 默认值，
 * 「从没填过凭据」会被显示成「已配置」——那等于骗用户。
 * 插件侧 `src/index.js` 的 Config 同样遵守这条。
 */
const Secret = () => Schema.string().role('secret').default(undefined)

const TestConfig = Schema.object({
  enabled: Schema.boolean().default(true),
  serverUrl: Schema.string().default(''),
  token: Secret(),
  apiKey: Secret(),
  userName: Schema.string().default(''),
  heartbeatInterval: Schema.number().default(300).min(10),
})

/** 内存 settings provider */
class MemoryProvider extends SettingsProvider {
  constructor(ctx, options = {}) {
    super(ctx)
    this.doc = options.doc ?? {}
    this.readOnly = options.readOnly === true
  }

  get writable() {
    return !this.readOnly
  }

  async load() {
    return this.doc
  }

  async persist(ns, section) {
    this.doc = { ...this.doc, [ns]: section }
  }
}

/** 起一套「webServer + settings + 桥路由」的真实环境 */
async function startHarness(options = {}) {
  const root = new Context()
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await root.plugin(MemoryProvider, options)

  let scope
  await root.plugin({
    name: 'test-owner',
    inject: ['settings', 'webServer'],
    apply(ctx) {
      scope = ctx.settings.register('dsh-client-info', TestConfig, { base: options.base ?? {} })
      ctx.effect(() => registerBridgeRoutes(ctx, options.hooks ?? {}))
    },
  })

  const port = root.webServer.port
  const call = async (path, body, init = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${BRIDGE_PREFIX}${path}`, {
      method: init.method ?? 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(init.method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
    })
    return { status: response.status, json: await response.json().catch(() => undefined) }
  }
  return { root, port, call, scope, provider: root.get('settings') }
}

test('describe 返回脱敏视图：secret 原文永不回传，只报告是否已配置', async () => {
  const { root, call } = await startHarness({
    doc: { 'dsh-client-info': { serverUrl: 'http://x:8080', token: 'super-secret', userName: '张三' } },
  })
  try {
    const { status, json } = await call('/describe')
    assert.equal(status, 200)
    assert.equal(json.ok, true)
    const body = JSON.stringify(json)
    assert.equal(body.includes('super-secret'), false, 'token 原文绝不能出现在响应中')
    assert.equal(json.value.value.userName, '张三', '非 secret 字段应正常返回')
    // secrets 只描述「是否已设置」
    const tokenSlot = json.value.secrets.find((s) => String(s.path) === 'token')
    assert.equal(tokenSlot.set, true)
    const apiKeySlot = json.value.secrets.find((s) => String(s.path) === 'apiKey')
    assert.equal(apiKeySlot.set, false, '未配置的 secret 应报告 set:false')
    assert.equal(typeof json.value.revision, 'number')
  } finally {
    await root.fiber.dispose()
  }
})

test('mutate 能写入并立即在 describe 中生效', async () => {
  const { root, call } = await startHarness()
  try {
    const before = await call('/describe')
    const write = await call('/mutate', {
      ops: [
        { op: 'set', path: ['serverUrl'], value: 'http://new:9090' },
        { op: 'set', path: ['heartbeatInterval'], value: 60 },
      ],
      expectedRevision: before.json.value.revision,
    })
    assert.equal(write.json.ok, true)
    assert.equal(write.json.value.value.serverUrl, 'http://new:9090')
    assert.equal(write.json.value.value.heartbeatInterval, 60)
  } finally {
    await root.fiber.dispose()
  }
})

test('mutate 写入 secret 后仍不回传原文', async () => {
  const { root, call } = await startHarness()
  try {
    const before = await call('/describe')
    const write = await call('/mutate', {
      ops: [{ op: 'set', path: ['token'], value: 'brand-new-token' }],
      expectedRevision: before.json.value.revision,
    })
    assert.equal(write.json.ok, true)
    assert.equal(JSON.stringify(write.json).includes('brand-new-token'), false)
    const slot = write.json.value.secrets.find((s) => String(s.path) === 'token')
    assert.equal(slot.set, true, '写入后应报告已配置')
  } finally {
    await root.fiber.dispose()
  }
})

test('unset 移除用户覆盖，回落到部署 base 层', async () => {
  const { root, call } = await startHarness({
    base: { serverUrl: 'http://deployed:8080' },
    doc: { 'dsh-client-info': { serverUrl: 'http://user:9999' } },
  })
  try {
    const before = await call('/describe')
    assert.equal(before.json.value.value.serverUrl, 'http://user:9999')
    const write = await call('/mutate', {
      ops: [{ op: 'unset', path: ['serverUrl'] }],
      expectedRevision: before.json.value.revision,
    })
    assert.equal(write.json.ok, true)
    assert.equal(write.json.value.value.serverUrl, 'http://deployed:8080', '应回落到 base 层')
  } finally {
    await root.fiber.dispose()
  }
})

test('Schema 约束在桥上同样生效（非法值被拒绝且不落盘）', async () => {
  const { root, call } = await startHarness()
  try {
    const before = await call('/describe')
    const write = await call('/mutate', {
      ops: [{ op: 'set', path: ['heartbeatInterval'], value: 1 }],
      expectedRevision: before.json.value.revision,
    })
    assert.equal(write.json.ok, false)
    assert.equal(write.json.code, 'rejected')
    const after = await call('/describe')
    assert.equal(after.json.value.value.heartbeatInterval, 300, '非法写入不应改变已存值')
  } finally {
    await root.fiber.dispose()
  }
})

test('过期 revision 被拒绝，防止界面脏写覆盖并发修改', async () => {
  const { root, call, scope } = await startHarness()
  try {
    const stale = await call('/describe')
    // 模拟另一处（文件编辑/另一个标签页）先写入，使 revision 前进
    await scope.update({ userName: '并发写入' })
    const write = await call('/mutate', {
      ops: [{ op: 'set', path: ['userName'], value: '界面写入' }],
      expectedRevision: stale.json.value.revision,
    })
    assert.equal(write.json.ok, false, '持有过期 revision 的写入必须被拒绝')
    const after = await call('/describe')
    assert.equal(after.json.value.value.userName, '并发写入', '先写入的值不应被覆盖')
  } finally {
    await root.fiber.dispose()
  }
})

test('拒绝越权 ops：非单级路径、未知操作', async () => {
  const { root, call } = await startHarness()
  try {
    for (const ops of [
      [{ op: 'set', path: ['a', 'b'], value: 1 }],
      [{ op: 'set', path: [], value: 1 }],
      [{ op: 'delete', path: ['serverUrl'] }],
      [],
    ]) {
      const write = await call('/mutate', { ops })
      assert.equal(write.json.ok, false, `应拒绝：${JSON.stringify(ops)}`)
    }
  } finally {
    await root.fiber.dispose()
  }
})

test('只读存储下写入被拒绝', async () => {
  const { root, call } = await startHarness({ readOnly: true })
  try {
    const before = await call('/describe')
    assert.equal(before.json.writable, false, '应告知界面存储只读')
    const write = await call('/mutate', { ops: [{ op: 'set', path: ['userName'], value: 'x' }] })
    assert.equal(write.json.ok, false)
  } finally {
    await root.fiber.dispose()
  }
})

test('非 POST 方法被拒绝', async () => {
  const { root, call } = await startHarness()
  try {
    const { status } = await call('/describe', undefined, { method: 'GET' })
    assert.equal(status, 405)
  } finally {
    await root.fiber.dispose()
  }
})

test('probe 钩子被调用并原样返回结果', async () => {
  let called = 0
  const { root, call } = await startHarness({
    hooks: {
      probe: async () => {
        called += 1
        return { reachable: true, message: '连接成功', clientId: 'aa:bb:cc:dd:ee:ff' }
      },
    },
  })
  try {
    const { json } = await call('/probe')
    assert.equal(json.ok, true)
    assert.equal(called, 1)
    assert.equal(json.value.reachable, true)
    assert.equal(json.value.clientId, 'aa:bb:cc:dd:ee:ff')
  } finally {
    await root.fiber.dispose()
  }
})

test('notify-test 钩子被调用并原样返回结果', async () => {
  let called = 0
  const { root, call } = await startHarness({
    hooks: {
      notifyTest: async () => {
        called += 1
        return { ok: true, channel: 'mail', message: '测试通知已发送' }
      },
    },
  })
  try {
    const { json } = await call('/notify-test')
    assert.equal(json.ok, true)
    assert.equal(called, 1)
    assert.equal(json.value.channel, 'mail')
  } finally {
    await root.fiber.dispose()
  }
})

test('未注入 notify-test 钩子时不注册该路由（不暴露空接口）', async () => {
  const { root, call } = await startHarness()
  try {
    const { status } = await call('/notify-test')
    assert.equal(status, 404)
  } finally {
    await root.fiber.dispose()
  }
})

test('isLoopbackRequest 只认本机地址', () => {
  const make = (remoteAddress) => ({ socket: { remoteAddress } })
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.0.0.53']) {
    assert.equal(isLoopbackRequest(make(address)), true, `应接受 ${address}`)
  }
  for (const address of ['192.168.0.106', '10.0.0.5', '::ffff:192.168.0.106', '', undefined]) {
    assert.equal(isLoopbackRequest(make(address)), false, `应拒绝 ${address}`)
  }
})

test('toWireView 保留 UI 需要的字段', () => {
  const view = toWireView({
    ns: 'dsh-client-info',
    value: { a: 1 },
    user: { a: 1 },
    base: {},
    secrets: [{ path: ['token'], set: true }],
    revision: 7,
    schema: { type: 'object' },
  })
  assert.equal(view.revision, 7)
  assert.equal(view.secrets[0].set, true)
  assert.deepEqual(view.value, { a: 1 })
})

test('settings 服务缺失时桥明确报告而不是静默失败', async () => {
  const root = new Context()
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await root.plugin({
    name: 'no-settings-owner',
    inject: ['webServer'],
    apply(ctx) {
      ctx.effect(() => registerBridgeRoutes(ctx))
    },
  })
  try {
    const response = await fetch(`http://127.0.0.1:${root.webServer.port}${BRIDGE_PREFIX}/describe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    const json = await response.json()
    assert.equal(json.ok, false)
    assert.equal(json.code, 'settings-absent')
  } finally {
    await root.fiber.dispose()
  }
})

/** 轮询等待条件成立 */
function waitFor(predicate, timeout = 3000) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        if (predicate()) return resolve()
      } catch {
        /* 条件函数内部偶发异常忽略，下一轮再试 */
      }
      if (Date.now() - start > timeout) return reject(new Error('waitFor 超时'))
      setTimeout(tick, 20)
    }
    tick()
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 打开一条到 presence SSE 路由的连接（仅本机），返回可销毁的对象 */
function openSse(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: `${BRIDGE_PREFIX}/presence` }, (res) => {
      let body = ''
      res.on('data', (chunk) => {
        body += chunk.toString()
      })
      resolve({ req, res, bodyRef: () => body })
    })
    req.on('error', reject)
  })
}

test('GET /presence 返回 SSE 头、首帧 ready 事件，并调用 hooks.presence.attach', async () => {
  let attached = 0
  const { root, port } = await startHarness({
    hooks: {
      presence: { attach: () => attached++, detach: () => {} },
    },
  })
  try {
    const { res, bodyRef } = await openSse(port)
    assert.equal(res.statusCode, 200)
    assert.match(res.headers['content-type'] || '', /text\/event-stream/)
    assert.match(res.headers['cache-control'] || '', /no-store/)
    await sleep(50)
    assert.match(bodyRef(), /event: ready/, '首帧应下发 ready 事件')
    assert.equal(attached, 1, '建立连接应调用一次 attach')
    res.destroy()
  } finally {
    await root.fiber.dispose()
  }
})

test('关闭 SSE 响应触发 hooks.presence.detach', async () => {
  let attached = 0
  let detached = 0
  const { root, port } = await startHarness({
    hooks: {
      presence: { attach: () => attached++, detach: () => detached++ },
    },
  })
  try {
    const { res } = await openSse(port)
    await sleep(50)
    assert.equal(attached, 1)
    res.destroy()
    // TCP 关闭传播到宿主 res.on('close') 需要一点时间
    await waitFor(() => detached >= 1)
    assert.equal(detached, 1, '连接关闭应调用一次 detach')
  } finally {
    await root.fiber.dispose()
  }
})

test('presence 路由对非 GET 方法返回 405', async () => {
  const { root, call } = await startHarness({
    hooks: { presence: { attach: () => {}, detach: () => {} } },
  })
  try {
    const { status } = await call('/presence', {}, { method: 'POST' })
    assert.equal(status, 405)
  } finally {
    await root.fiber.dispose()
  }
})

test('未注入 presence 钩子时不注册该路由（不暴露空接口）', async () => {
  const { root, call } = await startHarness()
  try {
    const { status } = await call('/presence', undefined, { method: 'GET' })
    assert.equal(status, 404)
  } finally {
    await root.fiber.dispose()
  }
})
