/**
 * 浏览器窗口在线追踪：把「有没有人开着 DSH 页面」变成一个可订阅的布尔量。
 *
 * 为什么需要这一层：DSH 宿主是长驻进程，浏览器页面只是它的一个视图。
 * 默认的会话语义（`sessionScope='host'`）是「宿主活着就算在线」，
 * 但如果业务想统计的是「用户实际使用时长」，那就得让会话跟随窗口
 * （`sessionScope='window'`）——本模块负责判定后者的在线状态。
 *
 * 感知手段是**宿主侧的 SSE 连接存活**而不是浏览器主动上报：
 * `beforeunload` + `sendBeacon` 在崩溃、强杀进程、断网、系统休眠时都不会发出，
 * 而 SSE 响应流的 `close` 事件由 TCP 层驱动，上述情况全都能捕获。
 *
 * 本模块是纯逻辑（定时器可注入），不依赖 Cordis 与 node:http，便于直接单测。
 *
 * @module
 */

/** 宽限期默认值（毫秒）：见 PresenceTracker 构造函数说明 */
export const DEFAULT_GRACE_MS = 10_000

/**
 * 窗口在线追踪器。
 *
 * 维护一个连接引用计数，并在「计数归零」与「真的判定为离线」之间
 * 留出一段宽限期。
 */
export class PresenceTracker {
  /**
   * @param {object} [options]
   * @param {number} [options.graceMs] 宽限期（毫秒），默认 10 秒。
   *
   *   **这个宽限期不是可有可无的调优项，而是正确性所必需**：浏览器
   *   `EventSource` 断线后会自动重连，因此「刷新页面」「切换设置页路由」
   *   在宿主侧看到的都是一次断开 + 一次重连。若计数归零就立刻判离线，
   *   用户按一次 F5 就会产生一对 CLOSE/LOGIN，把后端会话表刷爆。
   *   宽限期内只要有任何新连接接入，离线判定就被取消。
   *
   * @param {() => void} [options.onOnline] 从「无窗口」变为「有窗口」时调用
   * @param {() => void} [options.onOffline] 宽限期结束后仍无窗口时调用
   * @param {object} [options.logger]
   * @param {(fn: Function, ms: number) => Function} [options.setTimer]
   *   定时器实现，返回取消函数。默认用全局 setTimeout；在 Cordis 宿主里
   *   应传入 `ctx.setTimeout` 包装，使插件卸载时定时器被自动回收。
   */
  constructor({ graceMs = DEFAULT_GRACE_MS, onOnline, onOffline, logger, setTimer } = {}) {
    this.graceMs = Math.max(0, Number(graceMs) || 0)
    this.onOnline = onOnline
    this.onOffline = onOffline
    this.logger = logger
    this.setTimer =
      setTimer ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms)
        return () => clearTimeout(handle)
      })
    /** @type {Set<string|number|object>} 当前活跃连接的标识 */
    this.connections = new Set()
    /** 当前对外呈现的在线状态（宽限期内保持 true） */
    this.online = false
    /** 待执行的离线判定取消函数 */
    this.cancelPending = undefined
  }

  /** 当前活跃连接数 */
  get count() {
    return this.connections.size
  }

  /** 是否有离线判定正在宽限期内等待 */
  get pending() {
    return this.cancelPending !== undefined
  }

  /**
   * 接入一个连接（一个浏览器窗口/标签页建立 SSE 时调用）。
   *
   * 幂等：重复 attach 同一个 id 不会重复计数。
   *
   * @param {string|number|object} id 连接标识（同一连接的 attach/detach 必须一致）
   * @returns {boolean} 本次调用是否使状态变为在线
   */
  attach(id) {
    this.connections.add(id)
    // 有新连接就撤销待执行的离线判定——这正是刷新页面不该产生 CLOSE 的原因
    if (this.cancelPending !== undefined) {
      this.cancelPending()
      this.cancelPending = undefined
      this.logger?.debug?.('[dsh-client-info] 窗口在宽限期内重新接入，取消下线判定')
    }
    if (this.online) return false
    this.online = true
    this.logger?.info?.(`[dsh-client-info] 检测到 DSH 页面已打开（窗口数 ${this.count}）`)
    this.onOnline?.()
    return true
  }

  /**
   * 断开一个连接（SSE 响应流关闭时调用）。
   *
   * 计数未归零则什么都不做（多标签页场景下，关掉其中一个不算下线）。
   * 归零时启动宽限期，到期仍无连接才真正判离线。
   *
   * @param {string|number|object} id 连接标识
   */
  detach(id) {
    if (!this.connections.delete(id)) return
    if (this.count > 0) {
      this.logger?.debug?.(`[dsh-client-info] 一个 DSH 页面已关闭，仍有 ${this.count} 个在线`)
      return
    }
    if (!this.online) return
    // 归零：进入宽限期而不是立刻判离线
    if (this.graceMs === 0) {
      this.settleOffline()
      return
    }
    this.logger?.debug?.(
      `[dsh-client-info] 最后一个 DSH 页面已关闭，${this.graceMs}ms 宽限期后判定下线`,
    )
    this.cancelPending = this.setTimer(() => {
      this.cancelPending = undefined
      // 宽限期内可能又有窗口接入，这里必须重新确认
      if (this.count > 0) return
      this.settleOffline()
    }, this.graceMs)
  }

  /** 确认离线并通知 */
  settleOffline() {
    if (!this.online) return
    this.online = false
    this.logger?.info?.('[dsh-client-info] 所有 DSH 页面已关闭，判定为下线')
    this.onOffline?.()
  }

  /**
   * 释放追踪器：清空连接并取消待执行的判定。
   *
   * **刻意不触发 `onOffline`**：插件卸载时宿主自身的 CLOSE 上报流程
   * 会接管，这里再发一次就重复了。
   */
  dispose() {
    this.cancelPending?.()
    this.cancelPending = undefined
    this.connections.clear()
    this.online = false
  }
}
