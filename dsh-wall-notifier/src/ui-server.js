/**
 * Web 配置界面后端（桥）。
 *
 * <p>宿主启用了 `webServer` 时才由 `index.js` 调用 `registerUi`。整套配置界面的 UI
 * 在 `lib/client.js`（由 dsh 客户端运行时加载，渲染进原生设置面板），本文件只提供
 * 它需要的 JSON 桥，密钥不落浏览器：
 *
 *   - `GET  /<ns>/api/config` → 当前配置（经 `redactSecrets` 脱敏，附带 secrets 侧车）
 *   - `PUT  /<ns>/api/config` → 合并保存（`settings.update`），空字符串的密钥字段不入补丁
 *   - `POST /<ns>/api/test`   → 真正发一封测试信/消息，验证通道通不通
 *   - `GET  /<ns>/api/verify` → 跑 `verifyMail` / `verifyMessage` 自检（不发消息）
 *
 * <p>回环校验、JSON 收发、密钥空值剔除都来自共享包
 * `@sduwall/dsh-wall-settings-bridge`——与本仓其他插件是同一份实现，避免
 * 「一个插件收紧了来源校验、另一个忘了改」这种漏网。本插件沿用 GET/PUT 的旧
 * 契约（`lib/client.js` 已按其实现），因此不复用标准 describe/mutate 端点，
 * 只复用底层工具。
 *
 * <p>没开 `webServer` 的部署（纯 YAML / Schema 面板配置）完全不受影响——本文件不会被调用。
 *
 * @module
 */
import { redactSecrets } from '@deepseek-ai/dsh-settings'
import {
  createRouteGroup,
  isLoopbackRequest,
  readJsonBody,
  sendJson,
  stripEmptySecrets,
} from '@sduwall/dsh-wall-settings-bridge'

/**
 * @param {import('@deepseek-ai/cordis').Context['webServer']} webServer
 * @param {{ namespace: string, getSettings: () => any, api: any, schema: any }} deps
 */
export function registerUi(webServer, { namespace, getSettings, api, schema }) {
  const API = `/${namespace}/api` // /dsh-wall-notifier/api
  const routes = createRouteGroup(webServer)

  /**
   * 只允许本机来源：本桥能写入 SMTP 密码与 webhook 密钥，
   * 而 DSH 允许绑定 `0.0.0.0`，不校验来源等于把写密钥的接口暴露到整个网段。
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @returns {boolean} true 表示已拒绝，调用方应立即 return
   */
  function rejected(req, res) {
    if (isLoopbackRequest(req)) return false
    sendJson(res, 403, { ok: false, code: 'forbidden', error: '仅允许本机访问' })
    return true
  }

  // ---- /api/config：读(GET) + 写(PUT/POST) ----
  // 注意：webServer 的 exact 路由按 path 唯一键定（不看 method），所以读写必须
  // 共用同一条路径，由方法分支。路径重复注册会直接抛错。
  routes.register(`${API}/config`, async (req, res) => {
    if (rejected(req, res)) return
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
        body = await readJsonBody(req, { limit: 1_000_000 })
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
        return sendJson(res, 400, {
          ok: false,
          error: String(error instanceof Error ? error.message : error),
        })
      }
    }
    return sendJson(res, 405, { ok: false, error: 'method not allowed' })
  })

  // ---- POST /api/test：发一封测试 ----
  routes.register(`${API}/test`, async (req, res) => {
    if (rejected(req, res)) return
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    let body
    try {
      body = await readJsonBody(req, { limit: 1_000_000 })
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
  })

  // ---- GET /api/verify：通道自检（不发消息） ----
  routes.register(`${API}/verify`, async (req, res) => {
    if (rejected(req, res)) return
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
  })

  return () => routes.dispose()
}
