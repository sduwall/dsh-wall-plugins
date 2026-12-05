import { redactSecrets } from '@deepseek-ai/dsh-settings'

/**
 * 配置桥路由前缀（同源、默认仅回环）。
 *
 * 为什么需要自建路由：DSH 官方 `/api` 的 settings 读写被
 * `dsh-host-apiproxy` 的 `WEB_SETTINGS_NAMESPACES` 硬编码白名单挡住，
 * 仓库外的第三方命名空间一律返回 `settings-not-exposed`
 * （该包源码注释也把「让插件自行声明」列为待办）。
 * 因此本插件像社区插件那样，用自己的 loopback 路由重新暴露自己的命名空间。
 */
export const BRIDGE_PREFIX = '/api/dsh-client-info'

/** 允许通过本桥读写的命名空间——只有自己，绝不代理别人的配置 */
export const BRIDGE_NAMESPACE = 'dsh-client-info'

/** 条目 id 无法解析时的兜底后缀匹配（0.1.7+ describe 的 ns 形如 `dsh-client-info`） */
const ENTRY_ID_SUFFIX = 'dsh-client-info'

/**
 * 定位本插件的配置描述符。
 *
 * DSH 0.1.7-alpha.1 起 describe() 用 profile 条目 id 作 ns（由包名派生），
 * 与常量命名空间不一定相同；此时优先用运行时传入的 settingsKey，其次退回
 * 常量命名空间，最后按后缀兜底。定位不到就返回 undefined，绝不猜一个键去写。
 *
 * @param {{ describe: (options?: object) => Array<object> }} settings settings 服务
 * @param {() => string} [settingsKey] 运行时寻址键
 * @returns {object|undefined}
 */
export function locateDescriptor(settings, settingsKey) {
  const list = settings.describe({ redactSecrets: true })
  if (!Array.isArray(list)) return undefined

  const key = typeof settingsKey === 'function' ? settingsKey() : undefined
  if (typeof key === 'string' && key !== '') {
    const hit = list.find((item) => item?.ns === key)
    if (hit !== undefined) return hit
  }
  const legacy = list.find((item) => item?.ns === BRIDGE_NAMESPACE)
  if (legacy !== undefined) return legacy
  return list.find((item) => typeof item?.ns === 'string' && item.ns.endsWith(ENTRY_ID_SUFFIX))
}

/** 单次请求体上限（配置很小，给足余量即可，避免无界读取） */
const MAX_BODY_BYTES = 64 * 1024

/**
 * SSE 保活间隔（毫秒）。
 *
 * 浏览器把后台标签页的定时器降频，但**不会**主动断开 SSE 连接，所以保活
 * 的作用不是让浏览器活着，而是让宿主尽早发现「对端其实已经没了」——
 * 写入一个已断开的 socket 会立刻触发 `close`，从而把窗口计数收敛回来。
 */
const SSE_KEEPALIVE_MS = 25_000

/**
 * 判断请求是否来自本机回环地址。
 *
 * 该桥能写入凭据，所以默认只接受回环来源：DSH 的 webserver 允许
 * 绑定 `0.0.0.0`，那种部署下不做来源校验等于把 token 写入接口暴露到整个网段。
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isLoopbackRequest(req) {
  const address = req.socket?.remoteAddress
  if (typeof address !== 'string' || address === '') return false
  // 兼容 IPv4、IPv6 回环，以及 IPv4-mapped IPv6（::ffff:127.0.0.1）
  if (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1') return true
  if (address.startsWith('::ffff:')) return address.slice(7).startsWith('127.')
  return address.startsWith('127.')
}

/** 读取并解析 JSON 请求体；超限或非法 JSON 抛错 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** 统一 JSON 响应 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json;charset=UTF-8',
    'Content-Length': Buffer.byteLength(body),
    // 配置读写结果绝不缓存
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

/**
 * 把 settings 描述符整理成浏览器可安全消费的视图。
 *
 * `redactSecrets` 会剥掉 `role('secret')` 字段（token/apiKey），
 * 并给出 `secrets: [{ path, set }]` 说明「是否已配置」，
 * 因此凭据原文永不上线，UI 只显示「已配置 / 未配置」。
 *
 * @param {object} descriptor settings.describe 返回的单个命名空间描述符
 * @returns {object} 浏览器视图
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
 * 注册配置桥路由。
 *
 * 配置类路由均为 POST（避免任何形式的 GET 副作用歧义；读操作也走 POST 以统一处理）：
 * - `POST <prefix>/describe`    → 返回当前命名空间的脱敏视图（含 revision）
 * - `POST <prefix>/mutate`      → 按 `{ ops, expectedRevision }` 精确改字段
 * - `POST <prefix>/probe`       → 用当前**已保存**的配置试连服务端（不回传凭据）
 * - `POST <prefix>/notify-test` → 用当前**已保存**的通知配置发一条测试消息
 *
 * 另有一条长连接路由，因为 `EventSource` 只能发 GET：
 * - `GET  <prefix>/presence`    → SSE 长连接，用连接存活表示「DSH 页面开着」
 *
 * 用 `mutate`（而非 `replace`）是刻意的：浏览器持有的视图是**脱敏的**，
 * 若整体替换会把它从未见过的 secret 字段一并删除。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文（需 webServer 与 settings）
 * @param {object} [hooks] 可选钩子
 * @param {() => Promise<object>} [hooks.probe] 连接测试实现
 * @param {() => Promise<object>} [hooks.notifyTest] 通知测试实现
 * @param {{ attach: (id: number) => void, detach: (id: number) => void }} [hooks.presence]
 *   窗口在线追踪钩子；提供时注册 `GET <prefix>/presence` SSE 路由
 * @param {() => string} [hooks.settingsKey] 返回当前世代用于寻址 settings 描述符的键
 * @returns {() => void} 反注册函数
 */
export function registerBridgeRoutes(ctx, hooks = {}) {
  /** 描述符定位（describe 与 mutate 共用，避免两处走样） */
  const readDescriptor = (settings) => locateDescriptor(settings, hooks.settingsKey)

  /** 包一层统一的错误与来源处理 */
  const guard = (handler) => async (req, res) => {
    if (!isLoopbackRequest(req)) {
      // 该桥可写入凭据，非回环来源直接拒绝
      return sendJson(res, 403, { ok: false, code: 'forbidden', message: '仅允许本机访问' })
    }
    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST' })
    }
    const settings = ctx.get('settings')
    if (settings === undefined) {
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
      // 校验失败、修订冲突等都属于「请求被拒绝」，用 200 + ok:false 表达业务结果，
      // 与 DSH 官方 settings 通道的语义保持一致，便于前端统一处理。
      sendJson(res, 200, { ok: false, code: 'rejected', message })
    }
  }

  const disposeDescribe = ctx.webServer.register({
    kind: 'exact',
    path: `${BRIDGE_PREFIX}/describe`,
    handler: guard(async (req, res, settings) => {
      // redactSecrets 必须为 true：这是凭据不出网的边界。
      // describe() 返回描述符数组（同步），writable 是服务自身的属性。
      const descriptor = readDescriptor(settings)
      if (descriptor === undefined) {
        return sendJson(res, 200, {
          ok: false,
          code: 'namespace-unregistered',
          message: '插件尚未注册配置命名空间（可能已被 enabled=false 卸载）',
        })
      }
      sendJson(res, 200, { ok: true, value: toWireView(descriptor), writable: settings.writable })
    }),
  })

  const disposeMutate = ctx.webServer.register({
    kind: 'exact',
    path: `${BRIDGE_PREFIX}/mutate`,
    handler: guard(async (req, res, settings) => {
      const body = await readJsonBody(req)
      const ops = Array.isArray(body.ops) ? body.ops : undefined
      if (ops === undefined || ops.length === 0) {
        return sendJson(res, 200, { ok: false, code: 'rejected', message: 'ops 不能为空' })
      }
      // 只允许操作本命名空间内的字段，且路径必须是简单的一级字段名
      for (const op of ops) {
        if (op?.op !== 'set' && op?.op !== 'unset') {
          return sendJson(res, 200, { ok: false, code: 'rejected', message: `不支持的操作：${op?.op}` })
        }
        if (!Array.isArray(op.path) || op.path.length !== 1 || typeof op.path[0] !== 'string') {
          return sendJson(res, 200, { ok: false, code: 'rejected', message: 'path 必须是单级字段名' })
        }
      }
      // 先定位再写：0.1.7+ 的 mutate 第一个参数是条目 id，必须用 describe 给出的
      // 真实 ns，而不是我们以为的命名空间。
      const target = readDescriptor(settings)
      if (target === undefined) {
        return sendJson(res, 200, {
          ok: false,
          code: 'namespace-unregistered',
          message: '插件尚未注册配置命名空间（可能已被 enabled=false 卸载）',
        })
      }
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
    }),
  })

  // 连接测试：用宿主侧**已保存**的配置发一次真实上报，验证地址与 token 是否可用。
  // 由宿主发起而不是浏览器直连，既避开跨域，也让 token 不必离开宿主进程。
  const disposeProbe =
    hooks.probe === undefined
      ? undefined
      : ctx.webServer.register({
          kind: 'exact',
          path: `${BRIDGE_PREFIX}/probe`,
          handler: guard(async (req, res) => {
            const result = await hooks.probe()
            sendJson(res, 200, { ok: true, value: result })
          }),
        })

  // 通知测试：按已保存的通知配置发一条真实消息，验证通道与收件人。
  // 与 probe 同理，由宿主发起，凭据不经过浏览器。
  const disposeNotifyTest =
    hooks.notifyTest === undefined
      ? undefined
      : ctx.webServer.register({
          kind: 'exact',
          path: `${BRIDGE_PREFIX}/notify-test`,
          handler: guard(async (req, res) => {
            const result = await hooks.notifyTest()
            sendJson(res, 200, { ok: true, value: result })
          }),
        })

  // 窗口在线感知：SSE 长连接，「连接活着」即代表「DSH 页面开着」。
  //
  // 为什么用 SSE 而不是 beforeunload + sendBeacon：后者在浏览器崩溃、
  // 强杀进程、断网、系统休眠时都不会发出，而这些恰恰是最需要正确判定
  // 下线的场景。SSE 响应流的 close 由 TCP 层驱动，上述情况全都能捕获。
  /** @type {Set<import('node:http').ServerResponse>} 当前活跃的 SSE 响应，用于卸载时收尾 */
  const liveStreams = new Set()
  let nextStreamId = 1

  const disposePresence =
    hooks.presence === undefined
      ? undefined
      : ctx.webServer.register({
          kind: 'exact',
          path: `${BRIDGE_PREFIX}/presence`,
          handler: (req, res) => {
            if (!isLoopbackRequest(req)) {
              return sendJson(res, 403, { ok: false, code: 'forbidden', message: '仅允许本机访问' })
            }
            // EventSource 只会发 GET；其余方法明确拒绝而不是静默挂住连接
            if (req.method !== 'GET') {
              return sendJson(res, 405, {
                ok: false,
                code: 'method-not-allowed',
                message: '仅支持 GET（SSE）',
              })
            }

            const id = nextStreamId++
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
            }, SSE_KEEPALIVE_MS)

            liveStreams.add(res)
            let released = false
            /** 连接释放只允许生效一次（close 与 error 可能都触发） */
            const release = () => {
              if (released) return
              released = true
              clearInterval(keepalive)
              liveStreams.delete(res)
              hooks.presence.detach(id)
            }
            // close：浏览器关标签页/刷新/崩溃/断网都会触发（TCP 层）
            res.on('close', release)
            res.on('error', release)

            hooks.presence.attach(id)
          },
        })

  return () => {
    disposeDescribe()
    disposeMutate()
    disposeProbe?.()
    disposeNotifyTest?.()
    disposePresence?.()
    // 卸载时主动收尾：路由已注销，但已 hold 住的响应不会自行结束，
    // 不关掉浏览器会一直挂着一个永不返回的请求。
    for (const stream of [...liveStreams]) {
      liveStreams.delete(stream)
      stream.end()
    }
  }
}

export { redactSecrets }
