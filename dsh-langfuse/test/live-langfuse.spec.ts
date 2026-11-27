/**
 * 端到端"插件拦截 → OTLP 上报 → Langfuse 落库"验证（连真实本地 Langfuse）。
 *
 * 与常规单测不同：本文件不启动 mock collector，而是把你本地 Langfuse
 * （http://localhost:3000）当作接收端。它用真实的 DshLangfuseBackend +
 * cordis Context，喂入一段模拟会话事件流，shutdown 排空后查 ClickHouse
 * 确认 span 真的落库 —— 因此它验证的是"插件本身会不会拦截并上报"，
 * 而不是"Langfuse 服务端能不能收 curl"。
 *
 * 前置：Langfuse 已启动，且环境变量 LANGFUSE_HOST / LANGFUSE_PUBLIC_KEY /
 * LANGFUSE_SECRET_KEY 已注入（本地用 npm run test:live 自动读 .env；
 * 生产用系统环境变量）。ClickHouse 校验走本地 docker exec。
 *
 * 运行：npm run test:live
 *
 * 该测试默认跳过（live 模式需 LANGFUSE_LIVE=1，npm script 会自动设置），
 * 避免污染常规 npm test。
 */
import { execFileSync } from 'node:child_process'
import { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { DshLangfuseBackend, DshLangfuseMode } from '../src/index.js'
import { fakeSession, type SessionEventLike, sessionEvent } from './record.js'

const HOST = process.env.LANGFUSE_HOST ?? 'http://localhost:3000'

function liveEnabled(): boolean {
  return process.env.LANGFUSE_LIVE === '1'
}

function readCreds(): { publicKey: string; secretKey: string } {
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY
  const secretKey = process.env.LANGFUSE_SECRET_KEY
  if (!publicKey || !secretKey) {
    throw new Error(
      '缺少 LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY：本地请复制 .env.example 为 .env 并填值，生产请设置系统环境变量',
    )
  }
  return { publicKey, secretKey }
}

function clickhouseCount(traceMarker: string): number {
  // 插件把 session.id 映射到 span 的 session_id 字段（见 projection.ts），
  // 用本次唯一的 marker 精确匹配，避免数到别的 trace。
  const sql =
    `SELECT count() FROM default.events_core ` + `WHERE session_id LIKE '%${traceMarker}%'`
  const out = execFileSync(
    'docker',
    ['exec', 'langfuse-clickhouse-1', 'clickhouse-client', '--query', sql],
    { encoding: 'utf8' },
  )
  return Number.parseInt(out.trim(), 10) || 0
}

function emit(ctx: Context, session: unknown, event: SessionEventLike): void {
  ctx.emit('session/event', session as Session, event as unknown as SessionEvent)
}

describe.skipIf(!liveEnabled())('LIVE: 插件拦截 → 本地 Langfuse 落库', () => {
  it('真实的 DshLangfuseBackend 拦截会话事件并上报，ClickHouse 可查', async () => {
    const { publicKey, secretKey } = readCreds()
    const ctx = new Context()
    ctx.provide('sessions', { list: () => [] })

    // 唯一的 trace 标记，便于在 ClickHouse 里精确匹配本次验证。
    const marker = `dsh-live-verify-${Date.now()}`

    const backend = new DshLangfuseBackend(ctx, {
      mode: DshLangfuseMode.FULL,
      exporter: { url: `${HOST}/api/public/otel/v1/traces` },
      auth: { publicKey, secretKey },
      processor: { scheduledDelayMillis: 50 },
      context: { profile: 'langfuse-verify', clientId: 'local-test' },
    })

    const session = fakeSession(`live-${marker}`)
    emit(ctx, session, sessionEvent('turn/start', 1, { turn: 1, name: marker }, 1000))
    emit(
      ctx,
      session,
      sessionEvent(
        'step/start',
        2,
        { turn: 1, step: 0, model: 'deepseek-v4.1-flash', provider: 'opencode-zen' },
        1010,
      ),
    )
    emit(
      ctx,
      session,
      sessionEvent(
        'assistant/message',
        3,
        {
          turn: 1,
          step: 0,
          message: { role: 'assistant', content: [{ type: 'text', text: marker }] },
          usage: { inputTokens: 12, outputTokens: 7 },
        },
        1020,
      ),
    )
    emit(ctx, session, sessionEvent('step/end', 4, { turn: 1, step: 0 }, 1030))
    emit(
      ctx,
      session,
      sessionEvent('turn/end', 5, { turn: 1, reason: { kind: 'completed' } }, 1040),
    )

    // shutdown 会排空 BatchSpanProcessor，确保所有 span 都发出去。
    await backend.shutdown()
    // 给 worker 消费队列 + 写入 ClickHouse 一点时间（turn + generation 两条）。
    await new Promise((r) => setTimeout(r, 7000))

    const count = clickhouseCount(marker)
    console.log(`\n[live] trace 标记: ${marker}`)
    console.log(`[live] ClickHouse 命中 span 数: ${count}`)
    expect(count, '插件应拦截事件并上报，使带标记的 span 落入 ClickHouse').toBeGreaterThan(0)
  }, 20_000) // 含 7s 落库等待 + worker 消费缓冲
})
