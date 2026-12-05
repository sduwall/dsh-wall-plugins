/**
 * 共享设置桥的契约测试。
 *
 * 用内存 settings + 假 webServer + 假 HTTP 对象，逐条钉住那些「写错就会把凭据
 * 或者写权限漏到网段上」的判定：来源校验、请求体上限、密钥空值剔除、描述符定位、
 * mutate 的路径限制、卸载时收尾 SSE 连接。
 *
 * 跑法：node tests/bridge.test.mjs  或  npm test
 */
import assert from 'node:assert'
import { EventEmitter } from 'node:events'
import {
  createPresenceHandler,
  createGuard,
  isLoopbackRequest,
  locateDescriptor,
  readJsonBody,
  registerConfigBridge,
  sendJson,
  stripEmptySecrets,
} from '../src/index.js'

let passed = 0
const ok = (cond, msg) => {
  assert.ok(cond, msg)
  passed += 1
}

// ---- 来源校验 ----
ok(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' } }), 'IPv4 回环应放行')
ok(isLoopbackRequest({ socket: { remoteAddress: '::1' } }), 'IPv6 回环应放行')
ok(isLoopbackRequest({ socket: { remoteAddress: '::ffff:127.0.0.1' } }), 'IPv4-mapped 回环应放行')
ok(isLoopbackRequest({ socket: { remoteAddress: '::ffff:127.8.9.10' } }), 'mapped 的 127/8 应放行')
ok(!isLoopbackRequest({ socket: { remoteAddress: '192.168.1.9' } }), '局域网地址必须拒绝')
ok(!isLoopbackRequest({ socket: { remoteAddress: '::ffff:10.0.0.1' } }), 'mapped 的 10/8 必须拒绝')
ok(!isLoopbackRequest({}), '缺 socket 必须按不可信处理')

// ---- 请求体 ----
function bodyReq(text) {
  const req = {
    method: 'POST',
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(text, 'utf8')
    },
  }
  return req
}
ok(JSON.stringify(await readJsonBody(bodyReq('{"a":1}'))) === '{"a":1}', '合法 JSON 应解析')
ok(JSON.stringify(await readJsonBody(bodyReq(''))) === '{}', '空体应返回空对象')

let tooLarge = false
try {
  await readJsonBody(bodyReq('x'.repeat(200)), { limit: 100 })
} catch {
  tooLarge = true
}
ok(tooLarge, '超限请求体应抛错')

// ---- 密钥剔除 ----
const stripped = stripEmptySecrets({
  mail: { host: 'smtp.example.com', pass: '' },
  token: '',
  keep: 'v',
  list: [{ secret: '', n: 1 }],
})
ok(stripped.mail.host === 'smtp.example.com', '非密钥字段应保留')
ok(!('pass' in stripped.mail), '空密钥应剔除，避免覆盖已有值')
ok(!('token' in stripped), '顶层空密钥应剔除')
ok(stripped.keep === 'v', '普通字符串应原样保留')
ok(!('secret' in stripped.list[0]), '数组内的空密钥也应剔除')

// ---- 描述符定位 ----
const descriptors = [
  { ns: 'other', revision: 1 },
  { ns: 'wall-notifier', revision: 2 },
  { ns: 'dsh-client-info', revision: 3 },
]
const fakeSettings = { describe: () => descriptors }
ok(
  locateDescriptor(fakeSettings, { namespace: 'dsh-client-info' }).revision === 3,
  '常量命名空间应命中',
)
ok(
  locateDescriptor(fakeSettings, { namespace: 'dsh-client-info', settingsKey: () => 'wall-notifier' })
    .revision === 2,
  '运行时 settingsKey 优先于常量命名空间',
)
ok(
  locateDescriptor(fakeSettings, { namespace: 'client-info' }).revision === 3,
  '条目 id 后缀应能兜底命中',
)
ok(
  locateDescriptor(fakeSettings, { namespace: 'nope' }) === undefined,
  '定位不到时必须返回 undefined，不能猜一个键去写',
)

// ---- 路由：describe / mutate / 守卫 ----
const store = { value: { a: 1 }, revision: 1 }
const memSettings = {
  writable: true,
  describe: () => [
    {
      ns: 'demo',
      value: store.value,
      user: {},
      base: {},
      secrets: [{ path: ['token'], set: true }],
      revision: store.revision,
      schema: {},
    },
  ],
  mutate: async (ns, ops, expectedRevision) => {
    assert.equal(ns, 'demo')
    if (expectedRevision !== undefined && expectedRevision !== store.revision) {
      throw new Error('revision conflict')
    }
    for (const op of ops) {
      if (op.op === 'set') store.value[op.path[0]] = op.value
      else delete store.value[op.path[0]]
    }
    store.revision += 1
  },
}

const handlers = new Map()
const webServer = {
  register: ({ path, handler }) => {
    handlers.set(path, handler)
    return () => handlers.delete(path)
  },
}

let settingsAvailable = true
const ctx = {
  webServer,
  get: (name) => (name === 'settings' && settingsAvailable ? memSettings : undefined),
}

let probed = 0
const dispose = registerConfigBridge(ctx, {
  prefix: '/api/demo',
  namespace: 'demo',
  probe: async () => {
    probed += 1
    return { ok: true }
  },
})
ok(handlers.has('/api/demo/describe'), 'describe 路由应注册')
ok(handlers.has('/api/demo/mutate'), 'mutate 路由应注册')
ok(handlers.has('/api/demo/probe'), 'probe 钩子存在时应注册')
ok(!handlers.has('/api/demo/notify-test'), '未提供 notifyTest 时不应注册')
ok(!handlers.has('/api/demo/presence'), '未提供 presence 时不应注册')

function capture() {
  const res = {}
  res.writeHead = (s, h) => {
    res._s = s
    res._h = h
  }
  res.end = (b) => {
    res._buf = b
  }
  return res
}
function json(res) {
  return JSON.parse(String(res._buf))
}
async function call(path, { method = 'POST', body, remote = '127.0.0.1' } = {}) {
  const res = capture()
  const req = {
    method,
    socket: { remoteAddress: remote },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8')
    },
  }
  await handlers.get(path)(req, res)
  return res
}

const described = json(await call('/api/demo/describe'))
ok(described.ok === true, 'describe 应返回 ok')
ok(described.value.revision === 1, 'describe 应带 revision')
ok(described.value.secrets[0].set === true, 'describe 应带 secrets 侧车')
ok(described.writable === true, 'describe 应带 writable')

const forbidden = json(await call('/api/demo/describe', { remote: '192.168.1.7' }))
ok(forbidden.code === 'forbidden', '非回环来源必须 403')

const wrongMethod = json(await call('/api/demo/describe', { method: 'GET' }))
ok(wrongMethod.code === 'method-not-allowed', '非 POST 必须 405')

const mutated = json(await call('/api/demo/mutate', { body: { ops: [{ op: 'set', path: ['b'], value: 2 }] } }))
ok(mutated.ok === true, 'mutate 应成功')
ok(store.value.b === 2, 'mutate 应真的写入')

const badOp = json(await call('/api/demo/mutate', { body: { ops: [{ op: 'replace', path: ['b'], value: 3 }] } }))
ok(badOp.ok === false && badOp.code === 'rejected', '不支持的 op 必须拒绝')

const deepPath = json(await call('/api/demo/mutate', { body: { ops: [{ op: 'set', path: ['a', 'b'], value: 1 }] } }))
ok(deepPath.ok === false, '多级 path 必须拒绝')

const conflict = json(
  await call('/api/demo/mutate', {
    body: { ops: [{ op: 'set', path: ['c'], value: 1 }], expectedRevision: 0 },
  }),
)
ok(conflict.ok === false && conflict.message.includes('revision'), '修订冲突应原样回传原因')

settingsAvailable = false
const absent = json(await call('/api/demo/describe'))
ok(absent.code === 'settings-absent', 'settings 缺失应返回 settings-absent')
settingsAvailable = true

const probeRes = json(await call('/api/demo/probe'))
ok(probeRes.ok === true && probed === 1, 'probe 应调用钩子')

// ---- describeExtras：运行时状态随 describe 回传（0.1.1） ----
{
  const extrasHandlers = new Map()
  const extrasCtx = {
    webServer: {
      register: ({ path, handler }) => {
        extrasHandlers.set(path, handler)
        return () => extrasHandlers.delete(path)
      },
    },
    get: (name) => (name === 'settings' && memSettings ? memSettings : undefined),
  }
  const extrasDispose = registerConfigBridge(extrasCtx, {
    prefix: '/api/extras',
    namespace: 'demo',
    describeExtras: async () => ({ coexist: { blocked: true } }),
  })
  const res = capture()
  await extrasHandlers.get('/api/extras/describe')({
    method: 'POST',
    socket: { remoteAddress: '127.0.0.1' },
  }, res)
  const body = JSON.parse(String(res._buf))
  ok(body.ok === true && body.runtime?.coexist?.blocked === true, 'describeExtras 应出现在 runtime 字段')
  ok(body.value !== undefined, '配置视图不受 runtime 影响')
  extrasDispose()
}

dispose()
ok(handlers.size === 0, 'dispose 应注销全部路由')

// ---- SSE presence：连接计数与卸载收尾 ----
const streams = new Set()
let nextId = 1
const attached = []
const detached = []
const presenceHandlers = new Map()
const presenceDispose = registerConfigBridge(
  {
    webServer: {
      register: ({ path, handler }) => {
        presenceHandlers.set(path, handler)
        return () => presenceHandlers.delete(path)
      },
    },
    get: () => memSettings,
  },
  {
    prefix: '/api/demo',
    namespace: 'demo',
    presence: {
      attach: (id) => attached.push(id),
      detach: (id) => detached.push(id),
      keepAliveMs: 5,
    },
  },
)
ok(presenceHandlers.has('/api/demo/presence'), 'presence 钩子存在时应注册 SSE')

function sseRes() {
  const res = new EventEmitter()
  res.chunks = []
  res.writeHead = () => {}
  res.write = (chunk) => {
    res.chunks.push(String(chunk))
  }
  res.end = () => {
    res.ended = true
  }
  return res
}

const live = sseRes()
await presenceHandlers.get('/api/demo/presence')({ method: 'GET', socket: { remoteAddress: '127.0.0.1' } }, live)
ok(attached.length === 1 && attached[0] === 1, 'SSE 建立时应 attach')
ok(live.chunks.join('').includes('event: ready'), '应立刻发首帧')
live.emit('close')
ok(detached.length === 1 && detached[0] === 1, 'SSE 断开时应 detach')

const live2 = sseRes()
await presenceHandlers.get('/api/demo/presence')({ method: 'GET', socket: { remoteAddress: '127.0.0.1' } }, live2)
presenceDispose()
ok(live2.ended === true, '卸载时应把挂住的 SSE 响应收掉')

// 直接跑一遍 createGuard / createPresenceHandler 的边界，确认导出可用
ok(typeof createGuard({ getSettings: () => memSettings }) === 'function', 'createGuard 应可独立使用')
ok(typeof createPresenceHandler === 'function', 'createPresenceHandler 应可独立使用')
const sent = capture()
sendJson(sent, 200, { ok: true })
ok(sent._s === 200 && json(sent).ok === true, 'sendJson 应写出 JSON')

console.log(`all settings-bridge tests passed (${passed} assertions)`)
