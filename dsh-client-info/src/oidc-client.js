import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

/** OIDC 会话状态持久化文件名（位于 DSH profile 数据目录） */
export const OIDC_STATE_FILE = 'dsh-client-info-oidc.json'

/** 本地默认 IdP 地址（与 dsh-oidc-sso application-local.yml 一致） */
export const DEFAULT_ISSUER = 'http://127.0.0.1:9000'

/**
 * 默认 public 客户端（与 dsh-oidc-sso 种子 `wall-harness-desk` 一致）。
 * 回环 redirect_uri 用 `{port}` 占位注册，本地固定端口即可匹配。
 */
export const DEFAULT_CLIENT_ID = 'wall-harness-desk'

/** 直登等价回调地址（无浏览器监听，仅用于满足 redirect_uri 校验） */
export const DEFAULT_REDIRECT_URI = 'http://127.0.0.1:47821/oauth/callback'

/** access_token 提前量：到期前这么久就主动刷新 */
const REFRESH_AHEAD_MS = 120_000

/** access_token 有效期兜底（IdP 未给 expires_in 时） */
const ACCESS_LIFETIME_FALLBACK_MS = 3600_000

/** 随机 b64url 串 */
function randomB64url(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url')
}

/**
 * 生成 PKCE 材料与随机 state/nonce（RFC 7636 S256）。
 * challenge = base64url(SHA256(verifier))，与 IdP JwtSigner.pkceS256 对齐。
 */
export function generatePkce() {
  const verifier = randomB64url(32)
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url')
  return { verifier, challenge, state: randomB64url(16), nonce: randomB64url(16) }
}

/**
 * 拉取 OIDC discovery 文档并校验 issuer 一致。
 *
 * @param {string} issuer 令牌签发方地址
 * @param {{ fetch?: typeof fetch, timeout?: number }} [options]
 * @returns {Promise<{ issuer: string, tokenEndpoint: string, authorizationEndpoint: string, userinfoEndpoint: string }>}
 */
export async function discover(issuer, { fetch: fetchImpl = globalThis.fetch, timeout = 5000 } = {}) {
  const base = String(issuer ?? '').replace(/\/+$/, '')
  const res = await fetchImpl(`${base}/.well-known/openid-configuration`, {
    signal: AbortSignal.timeout(timeout),
  })
  if (!res.ok) throw new Error(`OIDC discovery HTTP ${res.status}`)
  const doc = await res.json()
  if (doc.issuer !== base) {
    throw new Error(`OIDC issuer 不匹配：期望 ${base}，实际 ${doc.issuer}`)
  }
  return {
    issuer: doc.issuer,
    tokenEndpoint: doc.token_endpoint,
    authorizationEndpoint: doc.authorization_endpoint,
    userinfoEndpoint: doc.userinfo_endpoint,
  }
}

/** 按 application/x-www-form-urlencoded 编码表单 */
function encodeForm(fields) {
  return new URLSearchParams(fields).toString()
}

/** 解析 JWT payload（仅取本地展示用声明，不做验签） */
function parseJwtPayload(token) {
  try {
    const payload = String(token).split('.')[1]
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return {}
  }
}

/**
 * OIDC 会话：口令直登换 access_token，refresh_token 轮换，仅持久化 refresh_token。
 *
 * <p>IdP 只支持 authorization_code(PKCE) 与 refresh_token 轮换（无 client_credentials）；
 * 无浏览器的 CLI/headless 场景走 `/password_login` 等价入口换取授权码。
 * 账号口令只用于本次直登，不落盘；重启后靠已持久化的 refresh_token 续期，
 * 刷新失效再重新要求配置凭据。
 *
 * <p>纯 Node 实现，`fetch` 可注入以便单测。
 */
export class OidcSession {
  /**
   * @param {object} options
   * @param {string} [options.issuer] IdP 地址
   * @param {string} [options.clientId] public 客户端 ID
   * @param {string} [options.username] 直登用户名（不落盘）
   * @param {string} [options.password] 直登口令（不落盘）
   * @param {string} [options.redirectUri] 回环回调地址
   * @param {string} [options.stateDir] 持久化目录（DSH home）
   * @param {object} [options.logger] 日志对象
   * @param {typeof fetch} [options.fetch] 可注入的 fetch
   * @param {number} [options.timeout] 单次请求超时（毫秒）
   * @param {() => number} [options.now] 可注入当前时间（毫秒）
   */
  constructor({
    issuer = DEFAULT_ISSUER,
    clientId = DEFAULT_CLIENT_ID,
    username,
    password,
    redirectUri = DEFAULT_REDIRECT_URI,
    stateDir,
    logger = console,
    fetch: fetchImpl = globalThis.fetch,
    timeout = 5000,
    now = Date.now,
  } = {}) {
    this.issuer = String(issuer ?? '').replace(/\/+$/, '')
    this.clientId = clientId
    this.username = username
    this.password = password
    this.redirectUri = redirectUri
    this.stateDir = stateDir
    this.logger = logger
    this.fetchImpl = fetchImpl
    this.timeout = timeout
    this.now = now
    /** @type {object|null} discovery 文档 */
    this.doc = null
    /** @type {{ accessToken?: string, refreshToken?: string, expiresAt: number, sub?: string, userName?: string, email?: string }|null} */
    this.tokens = null
    /** 并发刷新串行化，避免一次性 refresh_token 被并发消费 */
    this.pending = null
  }

  /** 是否已具备直登所需的完整凭据 */
  get configured() {
    return Boolean(this.issuer && this.clientId && this.username && this.password)
  }

  /** 是否已持有可续期的 refresh_token（内存或落盘） */
  get hasStoredRefresh() {
    return Boolean(this.tokens?.refreshToken)
  }

  async ensureDoc() {
    if (!this.doc) this.doc = await discover(this.issuer, { fetch: this.fetchImpl, timeout: this.timeout })
    return this.doc
  }

  /** 从落盘恢复 refresh_token（access_token 不持久化，重启后用 refresh 换新） */
  async loadPersisted() {
    if (!this.stateDir) return
    try {
      const file = path.join(this.stateDir, OIDC_STATE_FILE)
      const data = JSON.parse(await fs.readFile(file, 'utf8'))
      if (data.refreshToken) {
        this.tokens = {
          refreshToken: data.refreshToken,
          sub: data.sub,
          userName: data.userName,
          email: data.email,
          accessToken: undefined,
          expiresAt: 0,
        }
      }
    } catch {
      // 文件不存在或损坏：视为首次登录
    }
  }

  /** 持久化 refresh_token 与身份声明；不写账号口令、不落 access_token */
  async persist() {
    if (!this.stateDir || !this.tokens?.refreshToken) return
    try {
      await fs.mkdir(this.stateDir, { recursive: true })
      await fs.writeFile(
        path.join(this.stateDir, OIDC_STATE_FILE),
        JSON.stringify(
          {
            refreshToken: this.tokens.refreshToken,
            sub: this.tokens.sub,
            userName: this.tokens.userName,
            email: this.tokens.email,
            updatedAt: new Date(this.now()).toISOString(),
          },
          null,
          2,
        ),
      )
    } catch (error) {
      this.logger.warn?.(`[dsh-client-info] OIDC 刷新令牌落盘失败：${error.message}`)
    }
  }

  /** 调用 token 端点（authorization_code / refresh_token 共用） */
  async tokenRequest(body) {
    const doc = await this.ensureDoc()
    const res = await this.fetchImpl(doc.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: encodeForm(body),
      signal: AbortSignal.timeout(this.timeout),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok || !json) {
      throw new Error(`OIDC token 端点 HTTP ${res.status}${json?.error ? ` (${json.error}${json.error_description ? `: ${json.error_description}` : ''})` : ''}`)
    }
    return json
  }

  /** 把 token 端点返回的令牌集写入内存并提取身份声明 */
  applyTokenSet(json) {
    const claims = parseJwtPayload(json.access_token)
    this.tokens = {
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? this.tokens?.refreshToken,
      expiresAt: this.now() + (json.expires_in ? json.expires_in * 1000 : ACCESS_LIFETIME_FALLBACK_MS),
      sub: claims.sub,
      userName: claims.name || claims.preferred_username,
      email: claims.email,
    }
    return this.tokens
  }

  /** 口令直登：/password_login 换授权码，再用授权码兑换令牌集 */
  async passwordLogin() {
    await this.ensureDoc()
    const { verifier, challenge, state, nonce } = generatePkce()
    const loginRes = await this.fetchImpl(`${this.issuer}/password_login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: encodeForm({
        username: this.username,
        password: this.password,
        client_id: this.clientId,
        redirect_uri: this.redirectUri,
        scope: 'openid profile email',
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
      signal: AbortSignal.timeout(this.timeout),
    })
    const loginJson = await loginRes.json().catch(() => null)
    if (!loginRes.ok || !loginJson?.code) {
      throw new Error(
        `口令直登失败 HTTP ${loginRes.status}${loginJson?.error ? ` (${loginJson.error}${loginJson.error_description ? `: ${loginJson.error_description}` : ''})` : ''}`,
      )
    }
    const json = await this.tokenRequest({
      grant_type: 'authorization_code',
      code: loginJson.code,
      redirect_uri: this.redirectUri,
      client_id: this.clientId,
      code_verifier: verifier,
    })
    this.applyTokenSet(json)
    await this.persist()
    return this.tokens
  }

  /** 用 refresh_token 轮换出新的令牌集 */
  async refresh(refreshToken) {
    const json = await this.tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: this.clientId,
    })
    this.applyTokenSet(json)
    await this.persist()
    return this.tokens
  }

  /**
   * 获取可用的 access_token；拿不到返回 null（调用方走未配置降级，不阻断宿主）。
   * 并发调用共享同一个待决请求，避免重复直登/刷新。
   *
   * @returns {Promise<string|null>}
   */
  async getAccessToken() {
    if (!this.tokens) await this.loadPersisted()
    if (this.pending) return this.pending
    this.pending = this._resolveAccessToken().finally(() => {
      this.pending = null
    })
    return this.pending
  }

  async _resolveAccessToken() {
    const current = this.tokens
    if (current?.accessToken && current.expiresAt > this.now() + REFRESH_AHEAD_MS) {
      return current.accessToken
    }
    if (current?.refreshToken) {
      try {
        return (await this.refresh(current.refreshToken)).accessToken
      } catch (error) {
        this.logger.warn?.(`[dsh-client-info] refresh_token 轮换失败：${error.message}；尝试重新登录`)
        this.tokens = null
      }
    }
    if (this.configured) {
      try {
        return (await this.passwordLogin()).accessToken
      } catch (error) {
        this.logger.warn?.(`[dsh-client-info] OIDC 直登失败：${error.message}`)
        return null
      }
    }
    return null
  }

  /** 清除内存与落盘的刷新令牌（退出/登出） */
  async logout() {
    this.tokens = null
    if (this.stateDir) {
      try {
        await fs.unlink(path.join(this.stateDir, OIDC_STATE_FILE))
      } catch {
        // 文件不存在无需处理
      }
    }
  }
}
