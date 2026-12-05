/**
 * Web 配置界面后端（桥）。
 *
 * 宿主启用了 `webServer` 时才由 `index.js` 调用 `registerUi`。整套配置界面的 UI
 * 在 `lib/client.js`（由 dsh 客户端运行时加载，渲染进原生设置面板），本文件只提供
 * 它需要的 JSON 桥，密钥不落浏览器：
 *   - `GET  /api/config`  → 当前配置（经 `redactSecrets` 脱敏，附带 secrets 侧车）
 *   - `PUT  /api/config`  → 合并保存（`settings.update`），空字符串的密钥字段不入补丁，
 *                            以免把已有密钥覆盖成空
 *   - `POST /api/test`    → 真正发一封测试信/消息，验证通道通不通
 *   - `GET  /api/verify`  → 跑 `verifyMail` / `verifyMessage` 自检（不发消息）
 *
 * 没开 `webServer` 的部署（纯 YAML / Schema 面板配置）完全不受影响——本文件不会被调用。
 *
 * @module
 */
import { redactSecrets } from '@deepseek-ai/dsh-settings'

/** 密钥类字段名（leaf），保存时空串要剔除，避免覆盖已有密钥 */
const SECRET_KEYS = /^(pass|secret|token)$/i

/**
 * @param {import('@deepseek-ai/cordis').Context['webServer']} webServer
 * @param {{ namespace: string, getSettings: () => any, api: any, schema: any }} deps
 */
export function registerUi(webServer, { namespace, getSettings, api, schema }) {
  const PREFIX = `/${namespace}` // /dsh-wall-notifier
  const API = `${PREFIX}/api`
  const disposers = []

  // ---- /api/config：读(GET) + 写(PUT/POST) ----
  // 注意：webServer 的 exact 路由按 path 唯一键定（不看 method），所以读写必须
  // 共用同一条路径，由方法分支。路径重复注册会直接抛错。
  disposers.push(
    webServer.register({
    kind: 'exact',
    path: `${API}/config`,
    handler: async (req, res) => {
      // 每次请求现取：settings 的提供方 fiber 可能晚于 webServer 激活，
      // 注册时取一次会永久拿到 undefined。
      const settings = getSettings()
      if (settings == null) {
        return sendJson(res, 200, { ok: false, code: 'settings-absent', error: '宿主未启用 settings 服务' })
      }
      if (req.method === 'GET') {
        const raw = settings.get(namespace) ?? {}
        const { value, secrets } = redactSecrets(schema, raw)
        return sendJson(res, 200, {
          ok: true,
          config: value,
          secrets,
          namespace,
          writable: settings.writable !== false,
          documentPath: settings.documentPath,
        })
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        let body
        try {
          body = await readJson(req)
        } catch {
          return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' })
        }
        if (body == null || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { ok: false, error: '配置必须是对象' })
        }
        // 剔除空字符串的密钥字段：UI 没收到过明文，空着代表「不改」，不能拿去覆盖
        const patch = stripEmptySecrets(body)
        try {
          await settings.update(namespace, patch)
          const { secrets } = redactSecrets(schema, settings.get(namespace) ?? {})
          return sendJson(res, 200, { ok: true, secrets })
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: String(error instanceof Error ? error.message : error) })
        }
      }
      return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    },
    }),
  )

  // ---- POST /api/test：发一封测试 ----
  disposers.push(
    webServer.register({
    kind: 'exact',
    path: `${API}/test`,
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
      let body
      try {
        body = await readJson(req)
      } catch {
        return sendJson(res, 400, { error: '请求体不是合法 JSON' })
      }
      const channel = body.channel === 'im' ? 'im' : 'mail'
      const send = channel === 'im' ? api.sendMessage : api.sendMail
      try {
        const result = await send(
          {
            to: body.to ?? [],
            subject: body.subject ?? `[${namespace}] 连通性测试`,
            body: body.body ?? '这是一条来自 Web 配置界面的测试消息。',
          },
          {},
        )
        sendJson(res, 200, { ok: true, channel, result })
      } catch (error) {
        sendJson(res, 200, {
          ok: false,
          channel,
          error: String(error instanceof Error ? error.message : error),
        })
      }
    },
    }),
  )

  // ---- GET /api/verify：通道自检（不发消息） ----
  disposers.push(
    webServer.register({
    kind: 'exact',
    path: `${API}/verify`,
    handler: async (req, res) => {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
      const out = {}
      try {
        out.mail = await api.verifyMail({})
      } catch (error) {
        out.mail = { ok: false, error: String(error instanceof Error ? error.message : error) }
      }
      try {
        out.im = await api.verifyMessage({})
      } catch (error) {
        out.im = { ok: false, error: String(error instanceof Error ? error.message : error) }
      }
      sendJson(res, 200, out)
    },
    }),
  )

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* 忽略卸载顺序导致的重复释放 */
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 1_000_000) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

/**
 * 递归剔除「值为空字符串的密钥字段」。
 * UI 从未收到过密钥明文，保存时空着就是「保持不变」，绝不能拿空串去覆盖已有值。
 */
function stripEmptySecrets(node) {
  if (Array.isArray(node)) return node.map((item) => stripEmptySecrets(item))
  if (node === null || typeof node !== 'object') return node
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (SECRET_KEYS.test(key) && value === '') continue
    out[key] = stripEmptySecrets(value)
  }
  return out
}
