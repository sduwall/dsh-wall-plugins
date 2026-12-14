/**
 * 「客户端上报」互斥检测。
 *
 * <p>Wall Harness Desk（`wall-deepseek-harness-desk`，Tauri 应用）自带一套与本插件等价的
 * 会话上报：启动 LOGIN、每 300s HEARTBEAT、退出 CLOSE，`clientId` 取本机 MAC。
 * 两边同时开着时，管控端会收到同一 `clientId` 的两条在线会话（`loginTime` 不同），
 * 在线台数虚高，离线判定互相打架。
 *
 * <p>跨进程无法直接询问「客户端现在开着吗」，所以这里读**客户端的配置文件**
 * （`app_data_dir/cloud.json`，Tauri 按 identifier 分目录）来判断它的开关状态。
 * 只读两个字段（`baseUrl` / `sessionReportEnabled`），不碰任何凭据——
 * 客户端的 token 在 OIDC 登录态里，`cloud.json` 本身也不存凭据。
 *
 * <p>判定刻意不做「一刀切禁止」：只有**同一后端**才互相冲突。客户端指向另一个
 * dsh-manager（或还没配地址）时，两条链路写的是不同台账，不该互相阻塞。
 *
 * @module
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Tauri 应用的 identifier（决定 `app_data_dir` 的目录名） */
export const DESK_APP_IDENTIFIER = 'com.sduwall.wall-deepseek-harness-desk'

/** 客户端配置文件名（`src-tauri/src/cloud.rs` 的 `CLOUD_CONFIG_FILE`） */
export const DESK_CLOUD_CONFIG_FILE = 'cloud.json'

/** 客户端默认后端地址（`cloud.rs` 的 `DEFAULT_BASE_URL`） */
export const DESK_DEFAULT_BASE_URL = 'http://127.0.0.1:8080'

/**
 * 列出客户端配置文件可能的位置。
 *
 * <p>按 Tauri v2 的 `app_data_dir()` 语义展开：Windows 用 `%APPDATA%`，
 * macOS 用 `~/Library/Application Support`，Linux 用 `$XDG_DATA_HOME`（缺省
 * `~/.local/share`）。返回数组而不是单值，便于以后容忍迁移过的旧目录。
 *
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string, homedir?: string }} [options]
 * @returns {string[]}
 */
export function deskConfigCandidates(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.homedir ?? os.homedir()
  if (platform === 'win32') {
    const appData = env.APPDATA
    return appData === undefined || appData === ''
      ? []
      : [path.join(appData, DESK_APP_IDENTIFIER, DESK_CLOUD_CONFIG_FILE)]
  }
  if (platform === 'darwin') {
    return [
      path.join(home, 'Library', 'Application Support', DESK_APP_IDENTIFIER, DESK_CLOUD_CONFIG_FILE),
    ]
  }
  const dataHome = env.XDG_DATA_HOME === undefined || env.XDG_DATA_HOME === '' ? path.join(home, '.local', 'share') : env.XDG_DATA_HOME
  return [path.join(dataHome, DESK_APP_IDENTIFIER, DESK_CLOUD_CONFIG_FILE)]
}

/**
 * 归一化后端地址，用于「是否同一后端」的比较。
 *
 * <p>只做大小写、尾部斜杠与默认端口级别的规整；不做 DNS 解析——`localhost` 与
 * `127.0.0.1` 视为不同地址是刻意的保守取舍：宁可漏判（允许共存）也不误判
 * （把用户的上报彻底挡住）。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeBaseUrl(value) {
  if (typeof value !== 'string') return ''
  let url = value.trim().toLowerCase()
  if (url === '') return ''
  if (!url.startsWith('http://') && !url.startsWith('https://')) url = `http://${url}`
  url = url.replace(/\/+$/, '')
  url = url.replace(/^http:\/\/([^/]+):80$/, 'http://$1').replace(/^https:\/\/([^/]+):443$/, 'https://$1')
  return url
}

/**
 * 读取客户端配置（找不到 / 解析失败都返回结构化结果，不抛错）。
 *
 * @param {{ candidates?: string[], fsModule?: typeof fs }} [options]
 * @returns {{
 *   installed: boolean,
 *   path: string,
 *   baseUrl: string,
 *   sessionReportEnabled: boolean,
 *   telemetryEnabled: boolean,
 *   error?: string,
 * }}
 */
export function readDeskConfig(options = {}) {
  const candidates = options.candidates ?? deskConfigCandidates()
  const fsModule = options.fsModule ?? fs
  for (const file of candidates) {
    let raw
    try {
      raw = fsModule.readFileSync(file, 'utf8')
    } catch {
      continue // 不存在或无权限：继续找下一个候选
    }
    try {
      const parsed = JSON.parse(raw)
      return {
        installed: true,
        path: file,
        baseUrl: normalizeBaseUrl(parsed?.baseUrl ?? DESK_DEFAULT_BASE_URL) || normalizeBaseUrl(DESK_DEFAULT_BASE_URL),
        // 字段缺失 = 客户端旧版本 / 首次运行，按「默认开启」处理（与 Rust 侧 default_true 一致）
        sessionReportEnabled: parsed?.sessionReportEnabled !== false,
        telemetryEnabled: parsed?.telemetryEnabled !== false,
      }
    } catch (error) {
      return {
        installed: true,
        path: file,
        baseUrl: '',
        sessionReportEnabled: false,
        telemetryEnabled: false,
        error: `客户端配置无法解析：${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }
  return {
    installed: false,
    path: candidates[0] ?? '',
    baseUrl: '',
    sessionReportEnabled: false,
    telemetryEnabled: false,
  }
}

/**
 * 判断本插件此刻是否该被客户端上报「挡住」。
 *
 * <p>冲突条件（全部满足）：
 * 1. 客户端已安装（能读到 `cloud.json`）；
 * 2. 客户端的会话上报开着；
 * 3. 两边后端是同一个（归一化后相等）。
 *
 * 解析失败时**不阻塞**（fail-open）：宁可短暂重复上线，也不要因为读不懂一个新版
 * 客户端的配置就把上报彻底停掉。
 *
 * @param {{ serverUrl?: string, candidates?: string[], fsModule?: typeof fs }} [options]
 * @returns {{
 *   blocked: boolean,
 *   reason: 'client-missing' | 'client-report-off' | 'different-backend' | 'client-report-on' | 'unreadable' | 'plugin-disabled',
 *   clientInstalled: boolean,
 *   clientPath: string,
 *   clientBaseUrl: string,
 *   clientSessionReportEnabled: boolean,
 *   sameBackend: boolean,
 *   message: string,
 * }}
 */
export function checkDeskConflict(options = {}) {
  const client = readDeskConfig(options)
  const serverUrl = normalizeBaseUrl(options.serverUrl)
  const sameBackend = serverUrl !== '' && client.baseUrl !== '' && serverUrl === client.baseUrl
  const base = {
    clientInstalled: client.installed,
    clientPath: client.path,
    clientBaseUrl: client.baseUrl,
    clientSessionReportEnabled: client.sessionReportEnabled,
    sameBackend,
  }
  // 运维逃生阀：宿主显式关掉互斥检测（测试环境、或客户端与本插件确实要各发一路）
  if (options.disabled === true) {
    return { ...base, blocked: false, reason: 'disabled', message: '互斥检测已通过 DSH_CLIENT_INFO_DESK_GUARD=off 关闭' }
  }
  if (!client.installed) {
    return { ...base, blocked: false, reason: 'client-missing', message: '未检测到 Wall Harness Desk 客户端配置' }
  }
  if (client.error !== undefined) {
    return { ...base, blocked: false, reason: 'unreadable', message: client.error }
  }
  if (!client.sessionReportEnabled) {
    return { ...base, blocked: false, reason: 'client-report-off', message: '客户端会话上报已关闭，本插件可正常上报' }
  }
  if (!sameBackend) {
    return {
      ...base,
      blocked: false,
      reason: 'different-backend',
      message: `客户端上报指向 ${client.baseUrl || '另一个后端'}，与本插件不是同一台账，可共存`,
    }
  }
  return {
    ...base,
    blocked: true,
    reason: 'client-report-on',
    message:
      `检测到 Wall Harness Desk 正在向同一后端（${client.baseUrl}）上报在线会话。` +
      '为避免同一台机器出现两条在线会话，本插件已暂停上报。' +
      '请在该客户端「设置 → 云端」关闭「上报在线会话」后重新检测；' +
      '关闭那一项不影响客户端的使用遥测（/api/v1/track）。',
  }
}
