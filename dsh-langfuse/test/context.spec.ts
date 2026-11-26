import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base'
import { describe, expect, it } from 'vitest'
import { resolveConfig } from '../src/config.js'
import { SessionTimeline, type TimelineOptions } from '../src/projection.js'
import * as semconv from '../src/semconv.js'
import { ledger } from './record.js'

describe('multi-tenant context resolution', () => {
  it('builds profile@workspace environment when not provided', () => {
    const resolved = resolveConfig({
      mode: 'FULL' as never,
      exporter: { url: 'http://127.0.0.1:4318/api/public/otel/v1/traces' },
      auth: { publicKey: 'pk', secretKey: 'sk' },
      context: { profile: 'wall', workspaceCode: 'wall-web', clientId: 'client-1' },
    })
    expect(resolved.context.environment).toBe('wall@wall-web')
  })

  it('uses bare profile when no workspace', () => {
    const resolved = resolveConfig({
      mode: 'FULL' as never,
      exporter: { url: 'http://127.0.0.1:4318/api/public/otel/v1/traces' },
      auth: { publicKey: 'pk', secretKey: 'sk' },
      context: { profile: 'web' },
    })
    expect(resolved.context.environment).toBe('web')
  })

  it('honors an explicit environment override', () => {
    const resolved = resolveConfig({
      mode: 'FULL' as never,
      exporter: { url: 'http://127.0.0.1:4318/api/public/otel/v1/traces' },
      auth: { publicKey: 'pk', secretKey: 'sk' },
      context: { profile: 'wall', workspaceCode: 'wall-web', environment: 'custom-env' },
    })
    expect(resolved.context.environment).toBe('custom-env')
  })
})

describe('multi-tenant attributes on turn traces', () => {
  function foldTurn(context: TimelineOptions['context']): ReadableSpan[] {
    const inMemory = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(inMemory)],
    })
    const folder = new SessionTimeline(provider.getTracer('test'), {
      maxAttributeChars: 32_768,
      includeGenerationInput: false,
      context,
    })
    folder.fold(ledger(1, 'turn/start', { turn: 1 }, { time: 1000 }))
    folder.fold(ledger(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }, { time: 1100 }))
    return inMemory.getFinishedSpans()
  }

  it('stamps profile, workspace, client and environment as filterable metadata', () => {
    const spans = foldTurn({
      profile: 'wall',
      workspaceCode: 'wall-web',
      clientId: 'client-1',
      environment: 'wall@wall-web',
    })
    const turn = spans.find((s) => s.name === 'turn 1')
    expect(turn?.attributes[semconv.ATTR_LF_META_PROFILE]).toBe('wall')
    expect(turn?.attributes[semconv.ATTR_LF_META_WORKSPACE]).toBe('wall-web')
    expect(turn?.attributes[semconv.ATTR_LF_META_CLIENT]).toBe('client-1')
    expect(turn?.attributes[semconv.ATTR_LF_META_ENVIRONMENT]).toBe('wall@wall-web')
    expect(turn?.attributes[semconv.ATTR_LANGFUSE_USER_ID]).toBe('client-1')
  })

  it('omits empty context values', () => {
    const spans = foldTurn({
      profile: 'web',
      workspaceCode: '',
      clientId: '',
      environment: 'web',
    })
    const turn = spans.find((s) => s.name === 'turn 1')
    expect(turn?.attributes[semconv.ATTR_LF_META_PROFILE]).toBe('web')
    expect(turn?.attributes[semconv.ATTR_LF_META_WORKSPACE]).toBeUndefined()
    expect(turn?.attributes[semconv.ATTR_LANGFUSE_USER_ID]).toBeUndefined()
  })
})
