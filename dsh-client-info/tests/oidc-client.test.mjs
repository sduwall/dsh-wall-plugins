import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import crypto from 'node:crypto'
import {
  generatePkce,
  discover,
  OidcSession,
  OIDC_STATE_FILE,
  DEFAULT_ISSUER,
  DEFAULT_CLIENT_ID,
} from '../src/oidc-client.js'

const ISSUER = 'http://127.0.0.1:9000'

/** 造一个未验签的 JWT（仅取 payload 声明用） */
function makeJwt(claims) {
  const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc(claims)}.sig`
}

/** 构造桩 fetch：按 URL 分发，记录调用 */
function makeFetch(calls, { loginCode = 'auth-code-1', tokenJson, loginError } = {}) {
  return async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).includes('openid-configuration')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          userinfo_endpoint: `${ISSUER}/userinfo`,
        }),
      }
    }
    if (String(url).includes('/password_login')) {
      if (loginError) return { ok: false, status: 401, json: async () => ({ error: 'invalid_grant' }) }
      return { ok: true, status: 200, json: async () => ({ code: loginCode, state: 'x' }) }
    }
    if (String(url).includes('/token')) {
      return { ok: true, status: 200, json: async () => tokenJson }
    }
    throw new Error(`未预期的请求：${url}`)
  }
}

const tokenJson = {
  access_token: makeJwt({ sub: 'u-1', name: 'wall', preferred_username: 'wall', email: 'wall@localhost' }),
  refresh_token: 'rt-1',
  expires_in: 3600,
  token_type: 'Bearer',
}

async function tempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oidc-session-'))
  return dir
}

test('generatePkce：verifier/challenge/state/nonce 为 b64url，challenge 为 S256(verifier)', () => {
  const { verifier, challenge, state, nonce } = generatePkce()
  for (const v of [verifier, challenge, state, nonce]) {
    assert.match(v, /^[A-Za-z0-9_-]+$/)
  }
  const expected = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url')
  assert.equal(challenge, expected)
})

test('discover：拉取文档并校验 issuer 一致；issuer 不匹配抛错', async () => {
  const calls = []
  const doc = await discover(ISSUER, { fetch: makeFetch(calls, {}), timeout: 3000 })
  assert.equal(doc.tokenEndpoint, `${ISSUER}/token`)
  assert.equal(doc.issuer, ISSUER)

  const wrong = async () =>
    discover('http://127.0.0.1:9999', {
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ issuer: ISSUER }) }),
      timeout: 3000,
    })
  await assert.rejects(wrong, /issuer 不匹配/)
})

test('passwordLogin：直登换令牌集，refresh 落盘且不写账号口令', async () => {
  const calls = []
  const dir = await tempDir()
  const session = new OidcSession({
    issuer: ISSUER,
    clientId: DEFAULT_CLIENT_ID,
    username: 'wall',
    password: 'secret-123',
    stateDir: dir,
    logger: { warn: () => {}, info: () => {} },
    fetch: makeFetch(calls, { tokenJson }),
  })

  const tokens = await session.passwordLogin()
  assert.equal(tokens.refreshToken, 'rt-1')
  assert.ok(tokens.accessToken.startsWith('ey'))
  assert.equal(tokens.userName, 'wall')
  assert.equal(tokens.email, 'wall@localhost')

  // /password_login 表单携带完整 PKCE 与凭据
  const loginCall = calls.find((c) => c.url.includes('/password_login'))
  const form = Object.fromEntries(new URLSearchParams(loginCall.init.body))
  assert.equal(form.username, 'wall')
  assert.equal(form.password, 'secret-123')
  assert.equal(form.client_id, DEFAULT_CLIENT_ID)
  assert.equal(form.code_challenge_method, 'S256')
  assert.ok(form.code_challenge)
  assert.ok(form.code_verifier === undefined)

  // 落盘文件含 refresh_token，但不含账号口令
  const persisted = JSON.parse(await fs.readFile(path.join(dir, OIDC_STATE_FILE), 'utf8'))
  assert.equal(persisted.refreshToken, 'rt-1')
  assert.equal(persisted.username, undefined)
  assert.equal(persisted.password, undefined)
})

test('getAccessToken：内存 access 未过期时不再请求 token 端点', async () => {
  const calls = []
  const session = new OidcSession({
    issuer: ISSUER,
    username: 'wall',
    password: 'secret',
    stateDir: await tempDir(),
    logger: { warn: () => {}, info: () => {} },
    fetch: makeFetch(calls, { tokenJson }),
  })
  const first = await session.getAccessToken()
  assert.ok(first)
  const tokenCalls = calls.filter((c) => c.url.includes('/token') || c.url.includes('/password_login'))
  assert.equal(tokenCalls.length, 2) // 一次直登：password_login + token 兑换
  const second = await session.getAccessToken()
  assert.equal(second, first)
  assert.equal(calls.filter((c) => c.url.includes('/token') || c.url.includes('/password_login')).length, 2)
})

test('getAccessToken：有 refresh_token 时优先轮换，不走直登', async () => {
  const calls = []
  const dir = await tempDir()
  await fs.writeFile(
    path.join(dir, OIDC_STATE_FILE),
    JSON.stringify({ refreshToken: 'rt-old', sub: 'u-1' }),
  )
  const session = new OidcSession({
    issuer: ISSUER,
    username: 'wall',
    password: 'secret',
    stateDir: dir,
    logger: { warn: () => {}, info: () => {} },
    fetch: makeFetch(calls, { tokenJson }),
  })
  const token = await session.getAccessToken()
  assert.ok(token)
  const refreshCall = calls.find((c) => c.url.includes('/token'))
  const form = Object.fromEntries(new URLSearchParams(refreshCall.init.body))
  assert.equal(form.grant_type, 'refresh_token')
  assert.equal(form.refresh_token, 'rt-old')
  assert.equal(calls.some((c) => c.url.includes('/password_login')), false)
})

test('getAccessToken：refresh 失效后回退直登，仍失败则返回 null', async () => {
  const calls = []
  const dir = await tempDir()
  await fs.writeFile(path.join(dir, OIDC_STATE_FILE), JSON.stringify({ refreshToken: 'rt-dead' }))
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).includes('openid-configuration')) {
      return { ok: true, status: 200, json: async () => ({ issuer: ISSUER, token_endpoint: `${ISSUER}/token` }) }
    }
    if (String(url).includes('/token')) {
      // 旧 refresh 被拒
      return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) }
    }
    if (String(url).includes('/password_login')) {
      return { ok: false, status: 401, json: async () => ({ error: 'invalid_grant' }) }
    }
    throw new Error(`未预期：${url}`)
  }
  const session = new OidcSession({
    issuer: ISSUER,
    username: 'wall',
    password: 'wrong',
    stateDir: dir,
    logger: { warn: () => {}, info: () => {} },
    fetch: fetchImpl,
  })
  const token = await session.getAccessToken()
  assert.equal(token, null)
  assert.equal(calls.some((c) => c.url.includes('/password_login')), true, 'refresh 失败后应回退直登')
})

test('getAccessToken：无凭据且无 refresh 时返回 null，不发请求', async () => {
  const calls = []
  const session = new OidcSession({
    issuer: ISSUER,
    stateDir: await tempDir(),
    logger: { warn: () => {}, info: () => {} },
    fetch: makeFetch(calls, { tokenJson }),
  })
  assert.equal(session.configured, false)
  assert.equal(await session.getAccessToken(), null)
  assert.equal(calls.length, 0)
})

test('getAccessToken：并发调用共享同一个待决请求，不重复直登', async () => {
  const calls = []
  const session = new OidcSession({
    issuer: ISSUER,
    username: 'wall',
    password: 'secret',
    stateDir: await tempDir(),
    logger: { warn: () => {}, info: () => {} },
    fetch: makeFetch(calls, { tokenJson }),
  })
  const [a, b] = await Promise.all([session.getAccessToken(), session.getAccessToken()])
  assert.equal(a, b)
  assert.equal(calls.filter((c) => c.url.includes('/password_login')).length, 1)
})

test('logout：清除内存与落盘的 refresh_token', async () => {
  const dir = await tempDir()
  const session = new OidcSession({
    issuer: ISSUER,
    username: 'wall',
    password: 'secret',
    stateDir: dir,
    logger: { warn: () => {}, info: () => {} },
    fetch: makeFetch([], { tokenJson }),
  })
  await session.passwordLogin()
  assert.ok(await fs.access(path.join(dir, OIDC_STATE_FILE)).then(() => true).catch(() => false))
  await session.logout()
  assert.equal(session.hasStoredRefresh, false)
  await assert.rejects(fs.access(path.join(dir, OIDC_STATE_FILE)))
})
