#!/usr/bin/env node
/**
 * 用本插件目录的 .env 启动 dsh（跨平台，无需手动 export 环境变量）。
 *
 * 为什么需要它：cordis.patch.yml 从 process.env.LANGFUSE_* 读配置，这些变量
 * 必须在 dsh 进程里存在。Windows 上 `LANGFUSE_X=1 dsh` 这种前缀赋值不被 cmd
 * 支持，而 --env-file 又要改 node 启动参数。这个脚本直接读 .env 注入 env 后
 * spawn 全局 dsh，把 CLI 参数原样透传，三个平台行为一致。
 *
 * 用法：
 *   npm run dsh:live -- --profile langfuse-verify
 *
 * 生产环境不要用这个脚本：直接用系统环境变量或桌面端「可观测」设置页。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const envFile = resolve(here, '..', '.env')

if (!existsSync(envFile)) {
  console.error('[dsh-with-env] 缺少 .env，请先 cp .env.example .env 并填入 Langfuse 配置')
  process.exit(1)
}

/** 极简 .env 解析：KEY=VALUE、忽略空行和 # 注释、去掉可选的引号。 */
function parseEnv(text) {
  const out = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (
      value.length >= 2 &&
      ((value[0] === '"' && value.at(-1) === '"') || (value[0] === "'" && value.at(-1) === "'"))
    ) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

const envVars = parseEnv(readFileSync(envFile, 'utf8'))
const child = spawn('dsh', process.argv.slice(2), {
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: { ...process.env, ...envVars },
})
child.on('error', (err) => {
  console.error('[dsh-with-env] 启动 dsh 失败:', err.message)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 1)
})
