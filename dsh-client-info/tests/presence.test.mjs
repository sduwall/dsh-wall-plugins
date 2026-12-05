/**
 * 浏览器窗口在线追踪单测：验证引用计数、宽限期、重连取消、dispose 语义。
 *
 * PresenceTracker 是纯逻辑（定时器可注入），不依赖 Cordis 与 node:http，
 * 因此用可控的假定时器把「等 10 秒宽限」压缩成一次手动 flush，测试既快又确定。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { PresenceTracker, DEFAULT_GRACE_MS } from '../src/presence.js'

/**
 * 可控定时器：setTimer 把任务挂起，flush 时统一触发（已取消的任务跳过）。
 * 用来精确模拟「宽限期到期」这一刻，避免真等 10 秒。
 */
function fakeTimer() {
  let tasks = []
  const setTimer = (fn) => {
    const task = { fn, cancelled: false }
    tasks.push(task)
    return () => {
      task.cancelled = true
    }
  }
  const flush = () => {
    const due = tasks
    tasks = []
    for (const task of due) if (!task.cancelled) task.fn()
  }
  // 只数「尚未取消」的定时器：dispose 取消后的任务虽仍在数组里，但不应计入待判定
  return { setTimer, flush, pending: () => tasks.filter((t) => !t.cancelled).length }
}

test('初始状态：离线、无连接、无待判定', () => {
  const tracker = new PresenceTracker()
  assert.equal(tracker.online, false)
  assert.equal(tracker.count, 0)
  assert.equal(tracker.pending, false)
})

test('首个连接接入即判在线，并触发 onOnline；幂等连接不重复计数/触发', () => {
  let onlineCalls = 0
  const tracker = new PresenceTracker({ onOnline: () => onlineCalls++ })
  assert.equal(tracker.attach('a'), true, '首次接入应返回 true（变为在线）')
  assert.equal(tracker.online, true)
  assert.equal(tracker.count, 1)
  assert.equal(onlineCalls, 1)

  // 同一 id 重复 attach 是幂等的：计数不变，onOnline 不重复
  assert.equal(tracker.attach('a'), false)
  assert.equal(tracker.count, 1)
  assert.equal(onlineCalls, 1)

  // 第二处不同连接：计数 +1，但 onOnline 不再触发（已经是在线状态）
  assert.equal(tracker.attach('b'), false)
  assert.equal(tracker.count, 2)
  assert.equal(onlineCalls, 1)
})

test('多标签页：关掉其中一个不算下线', () => {
  let offlineCalls = 0
  const { setTimer, flush } = fakeTimer()
  const tracker = new PresenceTracker({ setTimer, onOffline: () => offlineCalls++ })

  tracker.attach('a')
  tracker.attach('b')
  tracker.detach('a')
  assert.equal(tracker.online, true, '仍有窗口应保持在线')
  assert.equal(offlineCalls, 0)
  assert.equal(tracker.pending, false)

  tracker.detach('b')
  assert.equal(tracker.pending, true, '最后一个关闭后进入宽限期')
  assert.equal(offlineCalls, 0, '宽限期内尚未判定离线')
  flush()
  assert.equal(offlineCalls, 1)
  assert.equal(tracker.online, false)
  assert.equal(tracker.pending, false)
})

test('宽限期内重新接入取消下线判定（刷新页面不应产生 CLOSE）', () => {
  let offlineCalls = 0
  let onlineCalls = 0
  const { setTimer, flush } = fakeTimer()
  const tracker = new PresenceTracker({
    setTimer,
    onOnline: () => onlineCalls++,
    onOffline: () => offlineCalls++,
  })

  tracker.attach('a')
  tracker.detach('a')
  assert.equal(tracker.pending, true)
  // 宽限期内新连接接入 → 取消待判定
  tracker.attach('a')
  assert.equal(tracker.pending, false, 're-attach 应取消待判定')
  assert.equal(onlineCalls, 1, '没有从离线恢复，onOnline 不应再触发')
  flush() // 即便定时器到点也不应判定离线
  assert.equal(offlineCalls, 0)
  assert.equal(tracker.online, true)
})

test('graceMs=0 时最后一个关闭立即判定离线', () => {
  let offlineCalls = 0
  const tracker = new PresenceTracker({ graceMs: 0, onOffline: () => offlineCalls++ })
  tracker.attach('a')
  tracker.detach('a')
  assert.equal(tracker.pending, false)
  assert.equal(offlineCalls, 1, 'graceMs=0 应立即判离线')
  assert.equal(tracker.online, false)
})

test('dispose 释放连接与定时器，且刻意不触发 onOffline', () => {
  let offlineCalls = 0
  let onlineCalls = 0
  const { setTimer, flush, pending } = fakeTimer()
  const tracker = new PresenceTracker({
    setTimer,
    onOnline: () => onlineCalls++,
    onOffline: () => offlineCalls++,
  })

  tracker.attach('a')
  tracker.detach('a')
  assert.equal(pending(), 1, 'dispose 前应有一个待判定定时器')
  tracker.dispose()
  assert.equal(tracker.count, 0)
  assert.equal(tracker.online, false)
  assert.equal(pending(), 0, 'dispose 应取消待判定定时器')
  flush() // 定时器已被取消，不应再触发
  assert.equal(offlineCalls, 0, 'dispose 不应触发 onOffline（避免与卸载流程重复）')
  assert.equal(onlineCalls, 1)
})

test('detach 未知 id 是安全的空操作', () => {
  const tracker = new PresenceTracker()
  assert.doesNotThrow(() => tracker.detach('nope'))
  assert.equal(tracker.online, false)
})

test('DEFAULT_GRACE_MS 为正数（10 秒）', () => {
  assert.equal(DEFAULT_GRACE_MS, 10_000)
})
