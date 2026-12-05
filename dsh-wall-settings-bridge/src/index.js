/**
 * DSH 插件共用的「设置桥」工具集。
 *
 * <p>背景：DSH 官方 `/api` 暴露的 settings 读写受 `dsh-host-apiproxy` 的
 * `WEB_SETTINGS_NAMESPACES` 硬编码白名单限制，仓库外的第三方命名空间一律返回
 * `settings-not-exposed`。因此自研插件都要自建一条 loopback 路由，把自己的
 * 命名空间重新暴露给浏览器里的设置页。
 *
 * <p>这条路每写一次都要重新处理同样的五件事：只允许本机来源、请求体大小上限、
 * `role('secret')` 字段不落浏览器、`revision` 乐观锁、路由卸载时把挂住的 SSE
 * 响应收掉。本包把它们收敛成一处，插件只需声明自己的前缀、命名空间和少数
 * 专属端点。
 *
 * <p>本包**不含 Cordis 插件入口**，也不自动注册任何东西：它只是宿主内可复用的
 * 纯函数与路由工厂，谁调用谁负责在自己的 fiber 里包裹 `dispose`。
 *
 * @module @sduwall/dsh-wall-settings-bridge
 */

/** 请求体默认上限：配置项都很小，给足余量即可，避免无界读取 */
export const DEFAULT_BODY_LIMIT = 64 * 1024

/**
 * 默认的「密钥字段」判定。
 *
 * <p>用于兜底剔除空串（UI 从未收到过明文，空着代表「保持不变」）。真正的脱敏边界
 * 仍由 `settings.describe({ redactSecrets: true })` 与 schema 上的 `role('secret')`
 * 决定，这里的正则只覆盖常见的扁平字段名。
 */
export const DEFAULT_SECRET_KEYS = /^(pass|passwd|password|secret|token|apiKey|api_key|accessToken|access_token|refreshToken|refresh_token)$/i

/**
 * 判断请求是否来自本机回环地址。
 *
 * <p>桥能写入凭据，而 DSH 的 webserver 允许绑定 `0.0.0.0`；不校验来源等于把
 * 写密钥的接口暴露到整个网段。真实 HTTP 请求一定有 `socket`，缺失时按「不可信」
 * 处理——测试里的假 req 需要自带 `socket.remoteAddress`。
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isLoopbackRequest(req) {
  const address = req?.socket?.remoteAddress
  if (typeof address !== 'string' || address === '') return false
  // 兼容 IPv4、IPv6 回环，以及 IPv4-mapped IPv6（::ffff:127.0.0.1）
  if (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1') return true
  if (address.startsWith('::ffff:')) return address.slice(7).startsWith('127.')
  return address.startsWith('127.')
}

/**
 * 统一 JSON 响应。
 *
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 * @param {{ headers?: Record<string,string> }} [options]
 */
export function sendJson(res, status, payload, options = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json;charset=UTF-8',
    'Content-Length': Buffer.byteLength(body),
    // 配置读写结果绝不缓存
    'Cache-Control': 'no-store',
    ...options.headers,
  })
  res.end(body)
}

/**
 * 读取并解析 JSON 请求体；超限或非法 JSON 抛错。
 *
 * <p>用 `for await` 而不是 `data`/`end` 事件：Node 的 IncomingMessage 本身是异步
 * 可迭代对象，这样既能配合 backpressure，也不必自己维护 error 清理。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {{ limit?: number }} [options]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function readJsonBody(req, options = {}) {
  const limit = options.limit ?? DEFAULT_BODY_LIMIT
  let text
  if (typeof req?.[Symbol.asyncIterator] === 'function') {
    // 真实 IncomingMessage 走异步迭代：能配合 backpressure，也不必自己清理 error
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > limit) throw new Error('请求体过大')
      chunks.push(chunk)
    }
    text = size === 0 ? '' : Buffer.concat(chunks).toString('utf8')
  } else {
    // 兜底：只实现了 data/end 事件的对象（测试夹具、被中间件包装过的请求）
    text = await new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on?.('data', (chunk) => {
        size += chunk.length
        if (size > limit) {
          reject(new Error('请求体过大'))
          req.destroy?.()
          return
        }
        chunks.push(Buffer.from(chunk))
      })
      req.on?.('end', () => {
        resolve(chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8'))
      })
      req.on?.('error', reject)
    })
  }
  if (text === '') return {}
  return JSON.parse(text)
}

/**
 * 递归剔除「值为空字符串的密钥字段」。
 *
 * <p>UI 从未收到过密钥明文，保存时空着就是「保持不变」，绝不能拿空串去覆盖已有值。
 *
 * @param {unknown} node
 * @param {{ secretKeys?: RegExp }} [options]
 * @returns {unknown}
 */
export function stripEmptySecrets(node, options = {}) {
  const secretKeys = options.secretKeys ?? DEFAULT_SECRET_KEYS
  if (Array.isArray(node)) return node.map((item) => stripEmptySecrets(item, options))
  if (node === null || typeof node !== 'object') return node
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (secretKeys.test(key) && value === '') continue
    out[key] = stripEmptySecrets(value, options)
  }
  return out
}

/**
 * 把 settings 描述符整理成浏览器可安全消费的视图。
 *
 * <p>`redactSecrets` 会剥掉 `role('secret')` 字段（token / 密码），并给出
 * `secrets: [{ path, set }]` 说明「是否已配置」，因此凭据原文永不上线。
 *
 * @param {object} descriptor settings.describe 返回的单个命名空间描述符
 * @returns {object}
 */
export function toWireView(descriptor) {
  return {
    ns: descriptor.ns,
    // 已通过 describe({ redactSecrets: true }) 脱敏
    value: descriptor.value,
    user: descriptor.user,
    base: descriptor.base,
    secrets: descriptor.secrets ?? [],
    revision: descriptor.revision,
    schema: descriptor.schema,
  }
}

/**
 * 定位某个命名空间的配置描述符。
 *
 * <p>DSH 0.1.7-alpha.1 起 `describe()` 用 profile 条目 id 作 `ns`（由包名派生），
 * 与常量命名空间不一定相同；这里优先用运行时传入的 `settingsKey`，其次退回
 * 常量命名空间，最后按后缀兜底。定位不到就返回 undefined，绝不猜一个键去写。
 *
 * @param {{ describe: (options?: object) => Array<object> }} settings
 * @param {{ namespace: string, settingsKey?: () => string }} options
 * @returns {object|undefined}
 */
export function locateDescriptor(settings, options) {
  const list = settings.describe({ redactSecrets: true })
  if (!Array.isArray(list)) return undefined

  const key = typeof options.settingsKey === 'function' ? options.settingsKey() : undefined
  if (typeof key === 'string' && key !== '') {
    const hit = list.find((item) => item?.ns === key)
    if (hit !== undefined) return hit
  }
  const legacy = list.find((item) => item?.ns === options.namespace)
  if (legacy !== undefined) return legacy
  return list.find(
    (item) => typeof item?.ns === 'string' && item.ns.endsWith(options.namespace),
  )
}

/**
 * 路由注册簿：统一收口 disposer，卸载时按注册逆序释放。
 *
 * <p>webServer 的 `register` 在不同 DSH 版本里可能返回 disposer，也可能返回
 * void；两种都兼容，卸载顺序出错也不抛（重复释放只会被忽略）。
 *
 * @param {{ register: (options: object) => (() => void)|void }} webServer
 * @returns {{ register: (path: string, handler: Function) => void, dispose: () => void }}
 */
export function createRouteGroup(webServer) {
  const disposers = []
  return {
    register(path, handler) {
      const dispose = webServer.register({ kind: 'exact', path, handler })
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    dispose() {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          /* 忽略卸载顺序导致的重复释放 */
        }
      }
    },
  }
}

/**
 * 造一个统一处理「来源 / 方法 / settings 缺失 / 异常」的包装器。
 *
 * <p>业务失败一律用 `HTTP 200 + ok:false` 表达，与 DSH 官方 settings 通道的语义
 * 保持一致，前端就不必区分「HTTP 层失败」和「配置层拒绝」。
 *
 * @param {{ getSettings: () => any, loopbackOnly?: boolean, method?: string }} options
 * @returns {(handler: (req: any, res: any, settings: any) => Promise<void>) => Function}
 */
export function createGuard(options) {
  const loopbackOnly = options.loopbackOnly !== false
  const method = options.method ?? 'POST'
  return (handler) => async (req, res) => {
    if (loopbackOnly && !isLoopbackRequest(req)) {
      return sendJson(res, 403, { ok: false, code: 'forbidden', message: '仅允许本机访问' })
    }
    if (method !== '*' && req.method !== method) {
      return sendJson(res, 405, {
        ok: false,
        code: 'method-not-allowed',
        message: `仅支持 ${method}`,
      })
    }
    const settings = options.getSettings()
    if (settings === undefined || settings === null) {
      return sendJson(res, 200, {
        ok: false,
        code: 'settings-absent',
        message: '当前部署未组合 settings 服务，无法通过界面保存配置',
      })
    }
    try {
      await handler(req, res, settings)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      sendJson(res, 200, { ok: false, code: 'rejected', message })
    }
  }
}

/** SSE 保活间隔（毫秒）：让宿主尽早发现「对端其实已经没了」 */
export const SSE_KEEPALIVE_MS = 25_000

/**
 * 造一个 SSE 在线连接处理器。
 *
 * <p>用 SSE 而不是 `beforeunload` + `sendBeacon`：后者在浏览器崩溃、强杀进程、
 * 断网、休眠时都不会发出，而这些恰恰最需要判定「用户已离开」。SSE 响应流的
 * `close` 由 TCP 层驱动，上述情况全都能捕获。
 *
 * @param {{
 *   attach: (id: number) => void,
 *   detach: (id: number) => void,
 *   keepAliveMs?: number,
 *   streams: Map<any, () => void>,
 *   nextId: () => number,
 * }} options
 * @returns {Function} HTTP handler
 */
export function createPresenceHandler(options) {
  const keepAliveMs = options.keepAliveMs ?? SSE_KEEPALIVE_MS
  return (req, res) => {
    if (!isLoopbackRequest(req)) {
      return sendJson(res, 403, { ok: false, code: 'forbidden', message: '仅允许本机访问' })
    }
    // EventSource 只会发 GET；其余方法明确拒绝而不是静默挂住连接
    if (req.method !== 'GET') {
      return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET（SSE）' })
    }

    const id = options.nextId()
    res.writeHead(200, {
      'Content-Type': 'text/event-stream;charset=UTF-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      // 反向代理（nginx 等）默认缓冲响应，会让 SSE 完全不工作
      'X-Accel-Buffering': 'no',
    })
    // 首帧立刻发出，让浏览器的 EventSource 进入 open 状态
    res.write(`retry: 3000\nevent: ready\ndata: ${id}\n\n`)

    const keepalive = setInterval(() => {
      // 注释行是合法的 SSE 帧，浏览器会忽略；写失败则说明对端已断开
      res.write(': keepalive\n\n')
    }, keepAliveMs)

    let released = false
    /** 连接释放只允许生效一次（close 与 error 可能都触发） */
    const release = () => {
      if (released) return
      released = true
      clearInterval(keepalive)
      options.streams.delete(res)
      options.detach(id)
    }
    // 记进表里，卸载时连定时器一起收掉——只 end 响应不清 interval 会让进程留一个
    // 永不停止的 5s 心跳。
    options.streams.set(res, release)
    // close：浏览器关标签页/刷新/崩溃/断网都会触发（TCP 层）
    res.on('close', release)
    res.on('error', release)

    options.attach(id)
  }
}

/**
 * 注册一整套配置桥路由。
 *
 * <p>标准端点（均为 POST，避免 GET 副作用歧义）：
 * - `POST <prefix>/describe` → 当前命名空间的脱敏视图（含 `revision`）
 * - `POST <prefix>/mutate`   → 按 `{ ops, expectedRevision }` 精确改字段
 *
 * <p>可选端点：
 * - `POST <prefix>/probe`       → 用已保存配置试连服务端（`probe` 钩子）
 * - `POST <prefix>/notify-test` → 用已保存配置发一条测试消息（`notifyTest` 钩子）
 * - `GET  <prefix>/presence`    → SSE 长连接，表示「设置页开着」（`presence` 钩子）
 *
 * <p>用 `mutate`（而非 `replace`）是刻意的：浏览器持有的是**脱敏**视图，
 * 整体替换会把它从未见过的 secret 字段一并删除。
 *
 * @param {any} ctx 插件上下文（需 `webServer`；`settings` 惰性读取）
 * @param {{
 *   prefix: string,
 *   namespace: string,
 *   settingsKey?: () => string,
 *   probe?: () => Promise<object>,
 *   notifyTest?: () => Promise<object>,
 *   presence?: { attach: (id: number) => void, detach: (id: number) => void, keepAliveMs?: number },
 *   describeExtras?: () => object | Promise<object>,
 * }} options
 * @returns {() => void} 反注册函数
 */
export function registerConfigBridge(ctx, options) {
  const routes = createRouteGroup(ctx.webServer)
  /** 描述符定位（describe 与 mutate 共用，避免两处走样） */
  const readDescriptor = (settings) =>
    locateDescriptor(settings, { namespace: options.namespace, settingsKey: options.settingsKey })
  const guard = createGuard({ getSettings: () => ctx.get('settings'), method: 'POST' })

  const unregistered = (res) =>
    sendJson(res, 200, {
      ok: false,
      code: 'namespace-unregistered',
      message: '插件尚未注册配置命名空间（可能已被 enabled=false 卸载）',
    })

  routes.register(`${options.prefix}/describe`, guard(async (req, res, settings) => {
    // redactSecrets 必须为 true：这是凭据不出网的边界。
    const descriptor = readDescriptor(settings)
    if (descriptor === undefined) return unregistered(res)
    // runtime：插件自己的运行时状态（如「与客户端上报冲突」），
    // 与配置视图分开，前端不必从中挑字段。
    const runtime =
      typeof options.describeExtras === 'function' ? await options.describeExtras() : undefined
    sendJson(res, 200, {
      ok: true,
      value: toWireView(descriptor),
      writable: settings.writable,
      ...(runtime === undefined ? {} : { runtime }),
    })
  }))

  routes.register(`${options.prefix}/mutate`, guard(async (req, res, settings) => {
    const body = await readJsonBody(req)
    const ops = Array.isArray(body.ops) ? body.ops : undefined
    if (ops === undefined || ops.length === 0) {
      return sendJson(res, 200, { ok: false, code: 'rejected', message: 'ops 不能为空' })
    }
    // 只允许 set/unset，且路径必须是简单的一级字段名
    for (const op of ops) {
      if (op?.op !== 'set' && op?.op !== 'unset') {
        return sendJson(res, 200, { ok: false, code: 'rejected', message: `不支持的操作：${op?.op}` })
      }
      if (!Array.isArray(op.path) || op.path.length !== 1 || typeof op.path[0] !== 'string') {
        return sendJson(res, 200, { ok: false, code: 'rejected', message: 'path 必须是单级字段名' })
      }
    }
    // 先定位再写：0.1.7+ 的 mutate 第一个参数是条目 id，必须用 describe 给出的真实 ns
    const target = readDescriptor(settings)
    if (target === undefined) return unregistered(res)
    await settings.mutate(
      target.ns,
      ops,
      typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
    )
    const descriptor = readDescriptor(settings)
    sendJson(res, 200, {
      ok: true,
      value: descriptor ? toWireView(descriptor) : undefined,
      writable: settings.writable,
    })
  }))

  // 连接测试：由宿主发起而不是浏览器直连，既避开跨域，也让凭据不必离开宿主进程。
  if (typeof options.probe === 'function') {
    routes.register(`${options.prefix}/probe`, guard(async (req, res) => {
      const result = await options.probe()
      sendJson(res, 200, { ok: true, value: result })
    }))
  }

  // 通知测试：与 probe 同理，按已保存的通知配置发一条真实消息。
  if (typeof options.notifyTest === 'function') {
    routes.register(`${options.prefix}/notify-test`, guard(async (req, res) => {
      const result = await options.notifyTest()
      sendJson(res, 200, { ok: true, value: result })
    }))
  }

  /** @type {Map<import('node:http').ServerResponse, () => void>} 活跃的 SSE 响应与释放函数，卸载时统一收尾 */
  const liveStreams = new Map()
  let nextStreamId = 1
  if (options.presence !== undefined) {
    routes.register(
      `${options.prefix}/presence`,
      createPresenceHandler({
        attach: options.presence.attach,
        detach: options.presence.detach,
        keepAliveMs: options.presence.keepAliveMs,
        streams: liveStreams,
        nextId: () => nextStreamId++,
      }),
    )
  }

  return () => {
    routes.dispose()
    // 路由已注销，但已 hold 住的响应不会自行结束，
    // 不关掉浏览器会一直挂着一个永不返回的请求。
    // 连保活定时器一起释放：只 end 响应会让进程留一个永不停止的 interval。
    for (const [stream, release] of [...liveStreams]) {
      release()
      stream.end()
    }
  }
}
