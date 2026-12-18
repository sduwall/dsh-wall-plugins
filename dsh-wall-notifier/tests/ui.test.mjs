/**
 * Web 配置后端桥（src/ui-server.js）自动化验证。
 * 不依赖浏览器、不依赖 DSH 宿主：用内存 settings + 收集路由的假 webServer，
 * 把真实 registerUi 挂上去，逐条断言路由 / 脱敏 / 深合并 / 测试 / 自检。
 *
 * 跑法：node tests/ui.test.mjs   或   pnpm run test:ui
 */
import assert from 'node:assert'
import { registerUi } from '../src/ui-server.js'
import { Config } from '../src/index.js'

const NS = 'dsh-wall-notifier'

// ---- 内存 settings（深合并） ----
const store = {}
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
function deepMerge(target, patch) {
  const out = isObject(target) ? { ...target } : {}
  for (const [k, v] of Object.entries(patch ?? {})) {
    out[k] = isObject(v) && isObject(out[k]) ? deepMerge(out[k], v) : v
  }
  return out
}
const settings = {
  writable: true,
  documentPath: '/tmp/settings.yaml',
  get: (ns) => store[ns] ?? {},
  // 真实 SettingsProvider 的写入 API 是 update/replace/mutate，没有 merge
  update: async (ns, patch) => {
    store[ns] = deepMerge(store[ns] ?? {}, patch)
  },
  describe: async () => Config,
}

// api.sendMail 记录是否被调用，用于验证 /api/test 路由
let sent = null
const api = {
  sendMail: async (req) => {
    sent = req
    return { id: 'test' }
  },
  sendMessage: async () => ({ id: 'test' }),
  verifyMail: async () => ({ ok: true }),
  verifyMessage: async () => ({ ok: true }),
}

// ---- 收集路由 ----
const exact = new Map()
const webServer = {
  register: ({ kind, path, handler }) => {
    if (kind === 'exact') exact.set(path, handler)
  },
}
registerUi(webServer, { namespace: NS, getSettings: () => settings, api, schema: Config })

// ---- 测试夹具 ----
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
async function callExact(path, { method = 'GET', body, remote = '127.0.0.1' } = {}) {
  const res = capture()
  // 桥只接受本机来源，夹具必须带上 socket.remoteAddress，否则一律 403
  const req = { method, url: path, socket: { remoteAddress: remote } }
  if (body !== undefined) {
    req.on = (ev, cb) => {
      if (ev === 'data') cb(Buffer.from(JSON.stringify(body)))
      if (ev === 'end') cb()
    }
  } else {
    req.on = () => {}
  }
  const h = exact.get(path)
  await h(req, res)
  return res
}

// ---- 断言 ----
let passed = 0
const ok = (cond, msg) => {
  assert.ok(cond, msg)
  passed += 1
  console.log(`  ✓ ${msg}`)
}

// 1) GET /api/config：脱敏 + secrets 侧车
{
  store[NS] = { mail: { smtp: { user: 'a@163.com', pass: 'secret-pass' } } }
  const res = await callExact(`/${NS}/api/config`)
  ok(res._s === 200, 'GET /api/config 返回 200')
  const data = json(res)
  // 前端 lib/client.js 的 reload() 以 r.ok 判定成功，缺了就永远显示「暂时无法读取通知配置」
  ok(data.ok === true, 'GET /api/config 响应带 ok: true')
  ok(data.writable === true, 'GET /api/config 响应带 writable')
  const passEntry = data.secrets.find((s) => s.path.join('.') === 'mail.smtp.pass')
  ok(passEntry && passEntry.set === true, 'secrets 侧车标记 mail.smtp.pass 已配置')
  const passVal = data.config?.mail?.smtp?.pass
  ok(passVal === undefined || passVal === '', '响应体不含明文密钥')
}

// 2) PUT /api/config：深合并 + 空串密钥不覆盖
{
  const res = await callExact(`/${NS}/api/config`, {
    method: 'PUT',
    body: { mail: { smtp: { pass: '', from: 'bot@163.com' } } },
  })
  ok(res._s === 200, 'PUT /api/config 返回 200')
  ok(json(res).ok === true, 'PUT /api/config 响应带 ok: true')
  ok(store[NS].mail.smtp.user === 'a@163.com', '深合并保留已有 user')
  ok(store[NS].mail.smtp.pass === 'secret-pass', '空串 pass 未覆盖已有密钥')
  ok(store[NS].mail.smtp.from === 'bot@163.com', 'from 正常写入')
}

// 3) PUT /api/config：真实密钥写入
{
  const res = await callExact(`/${NS}/api/config`, {
    method: 'PUT',
    body: { mail: { smtp: { pass: 'new-pass' } } },
  })
  ok(res._s === 200, 'PUT 写入真实密钥返回 200')
  ok(store[NS].mail.smtp.pass === 'new-pass', '真实密钥已写入 store')
}

// 4) POST /api/test：走 api.sendMail
{
  sent = null
  const res = await callExact(`/${NS}/api/test`, {
    method: 'POST',
    body: { channel: 'mail', to: ['x@y.com'], subject: 'hi', body: 'hello' },
  })
  ok(res._s === 200, 'POST /api/test 返回 200')
  ok(sent && sent.to[0] === 'x@y.com', '测试发送调用了 api.sendMail 且透传 to')
}

// 5) GET /api/verify：走 api.verifyMail/verifyMessage
{
  const res = await callExact(`/${NS}/api/verify`)
  ok(res._s === 200, 'GET /api/verify 返回 200')
  ok(json(res).mail?.ok === true, 'verify 调用了 api.verifyMail')
}

// 6) settings 晚于 webServer 激活：注册时不可用，之后的请求应自行恢复
{
  const late = new Map()
  const lateServer = {
    register: ({ kind, path, handler }) => {
      if (kind === 'exact') late.set(path, handler)
    },
  }
  let provided = null
  registerUi(lateServer, { namespace: NS, getSettings: () => provided, api, schema: Config })

  const res1 = capture()
  await late.get(`/${NS}/api/config`)(
    { method: 'GET', on: () => {}, socket: { remoteAddress: '127.0.0.1' } },
    res1,
  )
  ok(json(res1).code === 'settings-absent', 'settings 未激活时返回 settings-absent')

  provided = settings
  const res2 = capture()
  await late.get(`/${NS}/api/config`)(
    { method: 'GET', on: () => {}, socket: { remoteAddress: '127.0.0.1' } },
    res2,
  )
  ok(json(res2).ok === true, 'settings 激活后同一路由自行恢复（惰性取）')
}

// 7) 非本机来源：写密钥的接口必须拒绝
{
  const res = await callExact(`/${NS}/api/config`, { remote: '192.168.1.20' })
  ok(res._s === 403, '非回环来源读取配置返回 403')
  ok(json(res).code === 'forbidden', '非回环来源被标记 forbidden')
}

console.log(`\nall ui bridge tests passed (${passed} assertions)`)
