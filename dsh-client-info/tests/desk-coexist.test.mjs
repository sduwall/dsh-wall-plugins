/**
 * 「客户端上报互斥」判定测试。
 *
 * 覆盖三件事：
 * 1. 各平台配置路径按 Tauri `app_data_dir` 语义展开；
 * 2. `cloud.json` 的读取（缺失 / 解析失败 / 字段缺失）；
 * 3. 冲突矩阵：只有「同后端 + 客户端会话上报开着」才阻塞，其余一律放行（fail-open）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

import {
  DESK_APP_IDENTIFIER,
  DESK_CLOUD_CONFIG_FILE,
  checkDeskConflict,
  deskConfigCandidates,
  normalizeBaseUrl,
  readDeskConfig,
} from '../src/desk-coexist.js'

/** 伪造一个只读文件系统：给出 path → 内容 的映射 */
function fakeFs(files) {
  return {
    readFileSync(target, encoding) {
      assert.equal(encoding, 'utf8')
      if (target in files) return files[target]
      const error = new Error(`ENOENT: ${target}`)
      error.code = 'ENOENT'
      throw error
    },
  }
}

const CLOUD = `C:\\Users\\tester\\AppData\\Roaming\\${DESK_APP_IDENTIFIER}\\${DESK_CLOUD_CONFIG_FILE}`

test('Windows 路径：%APPDATA%/identifier/cloud.json', () => {
  const paths = deskConfigCandidates({
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' },
    homedir: 'C:\\Users\\tester',
  })
  assert.deepEqual(paths, [CLOUD])
})

test('Windows 无 APPDATA 时不返回任何候选', () => {
  assert.deepEqual(deskConfigCandidates({ platform: 'win32', env: {}, homedir: 'C:\\x' }), [])
})

test('macOS 路径：~/Library/Application Support/identifier/cloud.json', () => {
  const paths = deskConfigCandidates({ platform: 'darwin', env: {}, homedir: '/Users/tester' })
  assert.deepEqual(paths, [
    path.join('/Users/tester', 'Library', 'Application Support', DESK_APP_IDENTIFIER, DESK_CLOUD_CONFIG_FILE),
  ])
})

test('Linux 路径优先 XDG_DATA_HOME，缺省回落 ~/.local/share', () => {
  const withXdg = deskConfigCandidates({
    platform: 'linux',
    env: { XDG_DATA_HOME: '/data' },
    homedir: '/home/tester',
  })
  assert.deepEqual(withXdg, [path.join('/data', DESK_APP_IDENTIFIER, DESK_CLOUD_CONFIG_FILE)])
  const withoutXdg = deskConfigCandidates({ platform: 'linux', env: {}, homedir: '/home/tester' })
  assert.deepEqual(withoutXdg, [
    path.join('/home/tester', '.local', 'share', DESK_APP_IDENTIFIER, DESK_CLOUD_CONFIG_FILE),
  ])
})

test('normalizeBaseUrl：补协议、去尾斜杠、去默认端口', () => {
  assert.equal(normalizeBaseUrl('HTTP://127.0.0.1:8080/'), 'http://127.0.0.1:8080')
  assert.equal(normalizeBaseUrl('127.0.0.1:8080'), 'http://127.0.0.1:8080')
  assert.equal(normalizeBaseUrl('http://example.com:80'), 'http://example.com')
  assert.equal(normalizeBaseUrl('https://example.com:443/'), 'https://example.com')
  assert.equal(normalizeBaseUrl(''), '')
  assert.equal(normalizeBaseUrl(undefined), '')
})

test('readDeskConfig：文件缺失 → installed=false', () => {
  const result = readDeskConfig({ candidates: [CLOUD], fsModule: fakeFs({}) })
  assert.equal(result.installed, false)
  assert.equal(result.path, CLOUD)
})

test('readDeskConfig：字段缺失按默认开启处理（与 Rust default_true 一致）', () => {
  const result = readDeskConfig({
    candidates: [CLOUD],
    fsModule: fakeFs({ [CLOUD]: JSON.stringify({ baseUrl: 'http://127.0.0.1:8080' }) }),
  })
  assert.equal(result.installed, true)
  assert.equal(result.sessionReportEnabled, true)
  assert.equal(result.baseUrl, 'http://127.0.0.1:8080')
})

test('readDeskConfig：缺 baseUrl 时回落到客户端默认地址', () => {
  const result = readDeskConfig({
    candidates: [CLOUD],
    fsModule: fakeFs({ [CLOUD]: JSON.stringify({ sessionReportEnabled: false }) }),
  })
  assert.equal(result.baseUrl, 'http://127.0.0.1:8080')
  assert.equal(result.sessionReportEnabled, false)
})

test('readDeskConfig：坏 JSON 标记 installed 但给出 error，且不抛错', () => {
  const result = readDeskConfig({ candidates: [CLOUD], fsModule: fakeFs({ [CLOUD]: '{ 不是 json' }) })
  assert.equal(result.installed, true)
  assert.match(result.error ?? '', /无法解析/)
})

test('冲突：同后端 + 客户端会话上报开启 → blocked', () => {
  const result = checkDeskConflict({
    serverUrl: 'http://127.0.0.1:8080',
    candidates: [CLOUD],
    fsModule: fakeFs({
      [CLOUD]: JSON.stringify({ baseUrl: 'http://127.0.0.1:8080', sessionReportEnabled: true }),
    }),
  })
  assert.equal(result.blocked, true)
  assert.equal(result.reason, 'client-report-on')
  assert.equal(result.sameBackend, true)
  assert.match(result.message, /关闭「上报在线会话」/)
  assert.match(result.message, /不影响客户端的使用遥测/)
})

test('不冲突：客户端会话上报已关闭', () => {
  const result = checkDeskConflict({
    serverUrl: 'http://127.0.0.1:8080',
    candidates: [CLOUD],
    fsModule: fakeFs({
      [CLOUD]: JSON.stringify({ baseUrl: 'http://127.0.0.1:8080', sessionReportEnabled: false }),
    }),
  })
  assert.equal(result.blocked, false)
  assert.equal(result.reason, 'client-report-off')
})

test('不冲突：两边后端不同（各写各的台账）', () => {
  const result = checkDeskConflict({
    serverUrl: 'http://10.0.0.5:8080',
    candidates: [CLOUD],
    fsModule: fakeFs({
      [CLOUD]: JSON.stringify({ baseUrl: 'http://127.0.0.1:8080', sessionReportEnabled: true }),
    }),
  })
  assert.equal(result.blocked, false)
  assert.equal(result.reason, 'different-backend')
  assert.equal(result.sameBackend, false)
})

test('不冲突：未安装客户端', () => {
  const result = checkDeskConflict({
    serverUrl: 'http://127.0.0.1:8080',
    candidates: [CLOUD],
    fsModule: fakeFs({}),
  })
  assert.equal(result.blocked, false)
  assert.equal(result.reason, 'client-missing')
})

test('fail-open：客户端配置读不懂时不阻塞', () => {
  const result = checkDeskConflict({
    serverUrl: 'http://127.0.0.1:8080',
    candidates: [CLOUD],
    fsModule: fakeFs({ [CLOUD]: 'not-json' }),
  })
  assert.equal(result.blocked, false)
  assert.equal(result.reason, 'unreadable')
})

test('插件未配 serverUrl 时不误判为同后端', () => {
  const result = checkDeskConflict({
    serverUrl: '',
    candidates: [CLOUD],
    fsModule: fakeFs({
      [CLOUD]: JSON.stringify({ baseUrl: 'http://127.0.0.1:8080', sessionReportEnabled: true }),
    }),
  })
  assert.equal(result.blocked, false)
  assert.equal(result.reason, 'different-backend')
})

test('候选目录逐级回落：前面不存在时读后面的', () => {
  const alt = path.join(os.tmpdir(), 'alt-cloud.json')
  const result = readDeskConfig({
    candidates: [CLOUD, alt],
    fsModule: fakeFs({ [alt]: JSON.stringify({ sessionReportEnabled: false }) }),
  })
  assert.equal(result.installed, true)
  assert.equal(result.path, alt)
})

test('逃生阀：disabled=true 时不阻塞（DSH_CLIENT_INFO_DESK_GUARD=off）', () => {
  const result = checkDeskConflict({
    serverUrl: 'http://127.0.0.1:8080',
    disabled: true,
    candidates: [CLOUD],
    fsModule: fakeFs({
      [CLOUD]: JSON.stringify({ baseUrl: 'http://127.0.0.1:8080', sessionReportEnabled: true }),
    }),
  })
  assert.equal(result.blocked, false)
  assert.equal(result.reason, 'disabled')
  // 状态字段仍照实回填，方便设置页解释「为什么没挡」
  assert.equal(result.clientSessionReportEnabled, true)
})

