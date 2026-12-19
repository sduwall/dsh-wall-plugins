/**
 * 浏览器端 bundle（lib/client.js）契约测试。
 *
 * 它不在 React 运行时里渲染，而是复刻 DSH 客户端 loader 的握手：
 * 1. bundle 顶部通过 `window.__ModuleLoader__.load({ id, factory })` 注册自己；
 * 2. loader 用模块表绑定的 require 调用 factory，得到 bundle 的导出；
 * 3. cordis `registry.plugin` 从导出里读 `inject`（服务名）与 `apply`。
 *
 * 这里的断言对应上述每一步——尤其是 `inject`，漏了它 apply 里读
 * `ctx.slots` 会被 cordis Guard 拒绝（bundle 整体 FAILED）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
// 与浏览器端事件勾选表做一致性校验（纯模块，无 Cordis 依赖）
import { NOTIFY_EVENTS } from '../src/notifier.js'

const CLIENT_BUNDLE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'client.js')

/**
 * 在 VM 沙箱里执行浏览器 bundle：提供假的 `window.__ModuleLoader__`
 * 捕获握手，随后用桩 require 调用 factory 得到导出。
 */
function loadBundle() {
  const handoffs = []
  const sandbox = {
    console,
    window: { __ModuleLoader__: { load: (handoff) => handoffs.push(handoff) } },
  }
  sandbox.window.window = sandbox.window
  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(CLIENT_BUNDLE, 'utf8'), sandbox)

  assert.equal(handoffs.length, 1, 'bundle 应恰好注册一次握手')
  const handoff = handoffs[0]

  const module = { exports: {} }
  const exports = handoff.factory((specifier) => {
    if (specifier === 'react') {
      // 渲染期才用到 createElement；契约测试只调用 apply，桩即可
      return { createElement: () => { throw new Error('test: 不应在 apply 阶段渲染') } }
    }
    throw new Error(`bundle 不应 require 模块表之外的模块：${specifier}`)
  })
  return { handoff, exports }
}

test('bundle 以插件包名注册 __ModuleLoader__ 握手', () => {
  const { handoff } = loadBundle()
  assert.equal(handoff.id, '@sduwall/dsh-client-info')
  assert.equal(typeof handoff.factory, 'function')
})

test('bundle 导出 inject=slots，供 cordis fiber 注入（apply 读 ctx.slots）', () => {
  const { exports } = loadBundle()
  // 展开成宿主数组再断言：VM 域数组的原型与宿主不同，deepStrictEqual 会误报
  assert.deepEqual([...exports.inject], ['slots'], '必须声明 slots，否则 apply 访问 ctx.slots 被 Guard 拒绝')
})

test('bundle 导出 apply / ClientInfoSection / BRIDGE_PREFIX 并保持一致', () => {
  const { exports } = loadBundle()
  assert.equal(typeof exports.apply, 'function')
  assert.equal(typeof exports.ClientInfoSection, 'function')
  assert.equal(typeof exports.NotifyPanel, 'function')
  assert.equal(exports.BRIDGE_PREFIX, '/api/dsh-client-info')
})

test('界面事件勾选与宿主侧事件常量一致（键名错位会让配置静默失效）', () => {
  const { exports } = loadBundle()
  // 两边键名对不上时，用户在界面上勾了事件，宿主读到的却是另一个键——
  // 表现为「配了却不触发」，且没有任何报错，只能靠这条断言拦住
  // 比排序后的逗号串而不是数组：VM 域的数组原型与宿主不同，deepStrictEqual 会误报
  assert.equal(
    exports.NOTIFY_EVENT_FIELDS.map((field) => field.key).sort().join(','),
    [...NOTIFY_EVENTS].sort().join(','),
  )
  for (const field of exports.NOTIFY_EVENT_FIELDS) {
    assert.equal(typeof field.label, 'string', `事件 ${field.key} 缺少中文标签`)
  }
})

test('apply 通过 slots.inject 注册 settings.section（等待壳声明，不裸注册）', () => {
  const { exports } = loadBundle()
  const injected = []
  const entries = []

  /** 复刻 SlotRegistry 的最小行为：inject 等待声明后才执行注册回调 */
  const slots = {
    inject: (key, register) => {
      injected.push({ key, register })
      return () => {}
    },
    register: (options, component) => {
      entries.push({ options, component })
      return () => {}
    },
  }

  // apply 无返回值：slots.inject 的注册随 fiber 生命周期自动回收
  exports.apply({ slots })
  assert.equal(injected.length, 1)
  assert.equal(injected[0].key, 'settings.section')

  // 声明到达后执行注册回调：条目 id/order/文案与宿主侧保持一致
  injected[0].register()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].options.name, 'settings.section')
  assert.equal(entries[0].options.id, 'dsh-client-info')
  assert.equal(entries[0].options.order, 260)
  assert.equal(entries[0].options.label(), '客户端上报')
  assert.equal(entries[0].component, exports.ClientInfoSection)
})
