/**
 * 浏览器端 bundle 的**渲染**回归测试。
 *
 * 为什么需要它：`client-bundle.test.mjs` 只做 loader 握手与导出契约，
 * 从不执行组件函数。于是「`useState` 写在提前 `return` 之后」这类错误
 * 能一路通过全套测试，直到用户打开设置页才炸成 React #310 整块白屏。
 *
 * 这里实现一个迷你 React：只提供 Hook 规则校验所需的最小行为，
 * 并**强制执行「同一组件两次渲染的 Hook 数量必须一致」**——
 * 这正是 React #310（多了）/ #300（少了）的判定条件。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const CLIENT_BUNDLE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'lib',
  'client.js',
)

/** 依赖数组比较，语义与 React 一致（引用相等，长度变化视为变化） */
function sameDeps(prev, next) {
  if (prev === undefined || next === undefined) return false
  if (prev.length !== next.length) return false
  return prev.every((item, index) => item === next[index])
}

/**
 * 迷你 React 运行时。
 *
 * 用「当前实例」指针模拟 React 的 dispatcher，使同一个 react 对象
 * 能被多个组件实例复用（bundle 在 factory 阶段只 require 一次 react）。
 */
function createReactRuntime() {
  /** @type {any} 当前正在渲染的组件实例 */
  let current = null

  const react = {
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children
          .flat(Infinity)
          .filter((child) => child !== undefined && child !== null && child !== false),
      }
    },
    useState(initial) {
      return current.useState(initial)
    },
    useCallback(fn, deps) {
      return current.useCallback(fn, deps)
    },
    useEffect(fn, deps) {
      return current.useEffect(fn, deps)
    },
    useMemo(fn, deps) {
      return current.useMemo(fn, deps)
    },
  }

  /** 挂载一个组件，返回可驱动重渲染与 effect 刷新的句柄 */
  function mount(Component, props = {}) {
    const hooks = []
    /** 每次渲染消耗的 Hook 数量；用于复刻 React 的数量一致性校验 */
    let hookCount = null
    let cursor = 0
    let pendingEffects = []

    const instance = {
      tree: undefined,
      renderCount: 0,
      useState(initial) {
        const index = cursor++
        if (hooks[index] === undefined) {
          hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
        }
        const hook = hooks[index]
        const setState = (next) => {
          const value = typeof next === 'function' ? next(hook.value) : next
          if (value === hook.value) return
          hook.value = value
          render()
        }
        return [hook.value, setState]
      },
      useCallback(fn, deps) {
        const index = cursor++
        if (hooks[index] === undefined || !sameDeps(hooks[index].deps, deps)) {
          hooks[index] = { fn, deps }
        }
        return hooks[index].fn
      },
      useMemo(fn, deps) {
        const index = cursor++
        if (hooks[index] === undefined || !sameDeps(hooks[index].deps, deps)) {
          hooks[index] = { value: fn(), deps }
        }
        return hooks[index].value
      },
      useEffect(fn, deps) {
        const index = cursor++
        if (hooks[index] === undefined || !sameDeps(hooks[index].deps, deps)) {
          hooks[index] = { deps }
          pendingEffects.push(fn)
        }
      },
    }

    function render() {
      const previous = current
      current = instance
      cursor = 0
      try {
        instance.tree = Component(instance.props ?? props)
      } finally {
        current = previous
      }
      // 复刻 React 的不变量：Hook 数量在多次渲染间必须稳定。
      // 违反时 React 抛 #310（本次更多）或 #300（本次更少），整块 slot 崩溃。
      if (hookCount !== null && cursor !== hookCount) {
        throw new Error(
          `Hook 数量在重渲染时从 ${hookCount} 变成 ${cursor}——` +
            '说明有 Hook 写在了提前 return 之后（对应 React #310 / #300）',
        )
      }
      hookCount = cursor
      instance.renderCount += 1
    }

    /** 执行本轮排队的 effect，并等待其中的异步副作用（如 fetch 后 setState） */
    async function flushEffects() {
      for (let guard = 0; guard < 20 && pendingEffects.length > 0; guard++) {
        const effects = pendingEffects
        pendingEffects = []
        for (const effect of effects) await effect()
        // 让 effect 内部链式的 microtask（await fetch → setState）跑完
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    }

    instance.props = props
    render()
    return { instance, render, flushEffects, get tree() { return instance.tree } }
  }

  return { react, mount }
}

/** 递归收集树上的全部文本节点 */
function collectText(node, out = []) {
  if (node === undefined || node === null || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out)
    return out
  }
  for (const child of node.children ?? []) collectText(child, out)
  return out
}

/** 递归查找满足条件的第一个元素 */
function findNode(node, predicate) {
  if (node === undefined || node === null || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, predicate)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const found = findNode(child, predicate)
    if (found !== undefined) return found
  }
  return undefined
}

/** 按可见文本查找按钮 */
function findButton(tree, label) {
  return findNode(
    tree,
    (node) => node.type === 'button' && collectText(node).join('').includes(label),
  )
}

/** 按 label 文本定位同一行内的输入框（label 与 input 同为外层 div 的 children） */
function findLabeledInput(node, labelText) {
  let found
  const walk = (current) => {
    if (found) return
    if (Array.isArray(current)) {
      current.forEach(walk)
      return
    }
    if (!current || typeof current !== 'object') return
    const kids = current.children ?? []
    const label = kids.find((child) => typeof child === 'object' && collectText(child).join('').includes(labelText))
    if (label) {
      const input = kids.find((child) => typeof child === 'object' && child.type === 'input')
      if (input) {
        found = input
        return
      }
    }
    kids.forEach(walk)
  }
  walk(node)
  return found
}

/**
 * 在 VM 沙箱里加载 bundle，注入迷你 React 与可编程的 fetch 桩。
 *
 * @param {(url: string, init: object) => object} handler 返回 `{ ok, json }` 形态的响应
 */
function loadBundle(handler) {
  const runtime = createReactRuntime()
  const calls = []
  const sandbox = {
    console,
    window: { __ModuleLoader__: { load: (handoff) => handoffs.push(handoff) } },
    fetch: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body ?? '{}') })
      return handler(url, init)
    },
    setTimeout,
    clearTimeout,
  }
  const handoffs = []
  sandbox.window.window = sandbox.window
  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(CLIENT_BUNDLE, 'utf8'), sandbox)

  const exports = handoffs[0].factory((specifier) => {
    if (specifier === 'react') return runtime.react
    throw new Error(`bundle 不应 require 模块表之外的模块：${specifier}`)
  })
  return { exports, mount: runtime.mount, calls }
}

/** 一份典型的 describe 响应（脱敏视图） */
function describeResponse(overrides = {}) {
  return {
    ok: true,
    writable: true,
    value: {
      value: {
        enabled: true,
        serverUrl: 'http://127.0.0.1:8080',
        userName: 'zhangsan',
        heartbeatInterval: 300,
        requestTimeout: 5000,
        maxAttempts: 3,
        retryBaseDelay: 1000,
        reportOnClose: true,
        reportOnlineDuration: true,
        ...overrides,
      },
      user: { serverUrl: 'http://127.0.0.1:8080' },
      secrets: [{ path: ['oidc', 'password'], set: true }],
      revision: 'rev-1',
    },
  }
}

/** 构造一个 JSON 响应桩 */
function jsonOk(payload) {
  return { ok: true, status: 200, json: async () => payload }
}

test('ClientInfoSection 从「加载中」切到「就绪」时 Hook 数量不变（React #310 回归）', async () => {
  const { exports, mount } = loadBundle(() => jsonOk(describeResponse()))
  // 首屏是 loading 分支（会提前 return）；describe 落地后走完整分支。
  // 若有 Hook 写在提前 return 之后，这一步就会抛错。
  const view = mount(exports.ClientInfoSection)
  assert.match(collectText(view.tree).join(''), /正在读取配置/)
  await view.flushEffects()

  const text = collectText(view.tree).join('')
  assert.match(text, /基础配置/)
  assert.match(text, /上报参数/)
  assert.match(text, /事件通知/)
  assert.ok(view.instance.renderCount >= 2, '应至少重渲染一次（loading → ready）')
})

test('三个 tab 均可切换渲染，且切换不改变 Hook 数量', async () => {
  const { exports, mount } = loadBundle(() => jsonOk(describeResponse()))
  const view = mount(exports.ClientInfoSection)
  await view.flushEffects()

  // 基础配置：凭据与服务端地址
  assert.match(collectText(view.tree).join(''), /服务端地址/)

  // 切到「上报参数」：应出现数值字段，且不再有凭据字段
  findButton(view.tree, '上报参数').props.onClick()
  const advanced = collectText(view.tree).join('')
  assert.match(advanced, /心跳间隔|最大尝试次数/)
  assert.doesNotMatch(advanced, /服务端地址/)

  // 切到「事件通知」：挂载的是 NotifyPanel 组件本身。
  // 这里断言元素类型而不是文案——本 harness 不递归渲染子组件，
  // 子组件的内部渲染由下面单独 mount NotifyPanel 的用例覆盖。
  findButton(view.tree, '事件通知').props.onClick()
  const panel = findNode(view.tree, (node) => node.type === exports.NotifyPanel)
  assert.ok(panel, '「事件通知」tab 应挂载 NotifyPanel')
  assert.equal(panel.props.revision, 'rev-1', '应把 revision 透传给面板（用于乐观并发校验）')
  assert.equal(panel.props.writable, true)

  // 切回基础配置，确认可逆
  findButton(view.tree, '基础配置').props.onClick()
  assert.match(collectText(view.tree).join(''), /服务端地址/)
})

test('切 tab 不丢未保存草稿（跨页共用同一份 drafts）', async () => {
  const { exports, mount } = loadBundle(() => jsonOk(describeResponse()))
  const view = mount(exports.ClientInfoSection)
  await view.flushEffects()

  const input = findNode(
    view.tree,
    (node) => node.type === 'input' && node.props.type === 'text' && node.props.value === 'zhangsan',
  )
  assert.ok(input, '应能找到用户名输入框')
  input.props.onChange({ target: { value: 'lisi' } })

  findButton(view.tree, '上报参数').props.onClick()
  findButton(view.tree, '基础配置').props.onClick()

  const after = findNode(
    view.tree,
    (node) => node.type === 'input' && node.props.type === 'text' && node.props.value === 'lisi',
  )
  assert.ok(after, '切 tab 往返后草稿值应仍在')
})

test('配置桥不可用时渲染错误提示而不是崩溃', async () => {
  const { exports, mount } = loadBundle(() =>
    jsonOk({ ok: false, code: 'forbidden', message: '仅允许本机访问' }),
  )
  const view = mount(exports.ClientInfoSection)
  await view.flushEffects()

  const text = collectText(view.tree).join('')
  assert.match(text, /暂时无法读取配置/)
  assert.match(text, /仅允许本机访问/)
})

test('被客户端上报挡住时渲染阻塞提示，「重新检测」会打 coexist-retry', async () => {
  const blocked = describeResponse()
  blocked.runtime = {
    coexist: {
      blocked: true,
      reason: 'client-report-on',
      clientInstalled: true,
      clientPath: 'C:\\Users\\tester\\AppData\\Roaming\\com.sduwall.wall-deepseek-harness-desk\\cloud.json',
      clientBaseUrl: 'http://127.0.0.1:8080',
      clientSessionReportEnabled: true,
      sameBackend: true,
      message: '检测到 Wall Harness Desk 正在向同一后端上报在线会话。本插件已暂停上报。',
    },
  }
  const { exports, mount, calls } = loadBundle((url) =>
    url.endsWith('/coexist-retry')
      ? jsonOk({ ok: true, coexist: { ...blocked.runtime.coexist, blocked: false } })
      : jsonOk(blocked),
  )
  const view = mount(exports.ClientInfoSection)
  await view.flushEffects()

  const text = collectText(view.tree).join('')
  assert.match(text, /本插件已暂停上报/)
  assert.match(text, /同一后端只能有一路上报/)
  assert.match(text, /close\.json|cloud\.json/)

  const retry = findButton(view.tree, '重新检测')
  assert.ok(retry, '应提供「重新检测」按钮')
  await retry.props.onClick()
  await view.flushEffects()

  assert.ok(
    calls.some((call) => call.url.endsWith('/coexist-retry')),
    '点击后应调用 coexist-retry',
  )
})

test('未被挡住时显示常驻提醒而不是阻塞块', async () => {
  const payload = describeResponse()
  payload.runtime = {
    coexist: {
      blocked: false,
      reason: 'client-report-off',
      clientInstalled: true,
      clientPath: 'C:\\cloud.json',
      clientBaseUrl: 'http://127.0.0.1:8080',
      clientSessionReportEnabled: false,
      sameBackend: true,
      message: '客户端会话上报已关闭，本插件可正常上报',
    },
  }
  const { exports, mount } = loadBundle(() => jsonOk(payload))
  const view = mount(exports.ClientInfoSection)
  await view.flushEffects()

  const text = collectText(view.tree).join('')
  assert.match(text, /关闭「上报在线会话」/)
  assert.doesNotMatch(text, /本插件已暂停上报/)
  assert.equal(findButton(view.tree, '重新检测'), undefined)
})

test('NotifyPanel 可独立渲染，改动后重渲染 Hook 数量稳定', async () => {  const { exports, mount } = loadBundle(() => jsonOk({ ok: true }))
  const view = mount(exports.NotifyPanel, {
    value: { notify: { enabled: true } },
    revision: 'rev-1',
    writable: true,
    onNotice: () => {},
    onSaved: () => {},
  })

  const text = collectText(view.tree).join('')
  assert.match(text, /启用事件通知/)
  assert.match(text, /dsh-wall-notifier/)
  // 独占 tab 后不应再自带「事件通知」标题（外层标签页已有），避免视觉上重复一层
  assert.doesNotMatch(text, /^事件通知/)

  // 改一个文本字段：setDraft 是同步的，会立刻重渲染，
  // 从而撞上 Hook 数量校验（本面板的 Hook 全在函数顶部，应稳定通过）
  const prefix = findNode(
    view.tree,
    (node) => node.type === 'input' && node.props.value === '[DSH]',
  )
  assert.ok(prefix, '应能找到主题前缀输入框')
  prefix.props.onChange({ target: { value: '[PROD]' } })
  assert.ok(view.instance.renderCount >= 2, '改动草稿应触发重渲染')

  const after = findNode(
    view.tree,
    (node) => node.type === 'input' && node.props.value === '[PROD]',
  )
  assert.ok(after, '草稿值应回填到输入框')
})

test('OIDC 段字段正常渲染，保存时作为整块对象写回（密码留空保持不变）', async () => {
  const payload = describeResponse()
  payload.value.value.oidc = {
    issuer: 'http://127.0.0.1:9000',
    clientId: 'wall-harness-desk',
    username: 'deskuser',
  }
  const { exports, mount, calls } = loadBundle((url) =>
    url.endsWith('/mutate') ? jsonOk({ ok: true, value: payload.value, writable: true }) : jsonOk(payload),
  )
  const view = mount(exports.ClientInfoSection)
  await view.flushEffects()

  const text = collectText(view.tree).join('')
  assert.match(text, /OIDC 签发方/)
  assert.match(text, /OIDC 客户端 ID/)
  assert.match(text, /OIDC 登录账号/)
  assert.match(text, /OIDC 登录密码/)

  // 改账号草稿后保存：oidc 段应整块写回，保留未改动的 issuer / clientId
  const input = findLabeledInput(view.tree, 'OIDC 登录账号')
  assert.ok(input, '应能找到 OIDC 账号输入框')
  input.props.onChange({ target: { value: 'newname' } })
  await findButton(view.tree, '保存').props.onClick()
  await view.flushEffects()

  const mutate = calls.find((call) => call.url.endsWith('/mutate'))
  assert.ok(mutate, '保存应调用 mutate')
  const oidcOp = mutate.body.ops.find((op) => op.path[0] === 'oidc')
  assert.ok(oidcOp, 'oidc 段应作为整块对象写回单级路径')
  assert.equal(oidcOp.value.username, 'newname')
  assert.equal(oidcOp.value.issuer, 'http://127.0.0.1:9000')
  assert.equal(oidcOp.value.clientId, 'wall-harness-desk')
})
