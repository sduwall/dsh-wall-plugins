/**
 * 测试用内存版 settings 服务。
 *
 * <p>为什么需要它：`@deepseek-ai/dsh-settings` 0.2.x 把 0.1.x 的 `SettingsProvider`
 * 基类换成了 `SettingsForms`——后者绑死 `configEditor` + `profileContext`，会去读磁盘上
 * 的 profile patch，不适合当测试夹具。但插件与配置桥只依赖它的**鸭子类型接口**：
 * `describe({ redactSecrets })` / `mutate(ns, ops, revision)` / `update` / `replace` /
 * `writable` / `configure(presentation, owner)`。这里按同一契约做一个内存实现，
 * 既能跑 0.2.x 的代码路径，也不必伪造 loader 与磁盘。
 *
 * <p>三件事刻意做成与真实 SettingsForms 一致：
 *
 * 1. **脱敏在服务侧**：`describe({ redactSecrets: true })` 用 dsh-settings 自己的
 *    `redactSecrets` 剥掉 `role('secret')` 字段并给出 `secrets: [{ path, set }]`，
 *    所以桥/界面拿到的就是真实形状，测试断言才有意义。
 * 2. **revision 乐观锁**：写入前比对 `expectedRevision`，过期就抛
 *    `SettingsConflictError`（真实服务也是抛它，桥再映射成 `rejected`）。
 * 3. **校验在服务侧**：写入值先过 schema，非法值抛错——与真实 `configEditor.edit`
 *    的失败路径一致，不会出现「桥拒绝了但服务其实能收」这种假通过。
 *
 * <p>配置变更怎么传回插件：真实 0.2.x 里 loader 不是重载插件，而是把新的快照
 * **原地写进插件已持有的 volatile 引用**（`createVolatile` / `updateVolatile` 协议），
 * 再广播 `loader/volatile-update`。这里照做：`configure()` 记下插件 fiber，写入时按
 * 字段对 `fiber.effectiveConfig` 里的 volatile 引用做 `updateVolatile`，
 * 插件闭包里的 `config` 立刻看到新值，随后广播同名事件唤醒 `onChange()`。
 * 一定不要改用 `fiber.update()`——那会重载插件，会话被重建，与真实语义不符。
 * （测试里的插件桩通常不声明 `Config`，此时 cordis 不会包装 volatile 引用，
 * 插件拿到的是普通对象，就地赋值即可，语义等价。）
 *
 * @module tests/helpers/memory-settings
 */
import { Service } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { createVolatile, isVolatile, updateVolatile } from '@deepseek-ai/cosmokit'
import { redactSecrets, SettingsConflictError } from '@deepseek-ai/dsh-settings'

/** 默认命名空间：本插件在 profile 里的条目 id */
const DEFAULT_NS = 'dsh-client-info'

/** 把 schemastery 的 volatile 包装还原成普通对象（cordis 的 Config 校验只吃普通值） */
export function unwrap(node) {
  if (node !== null && typeof node === 'object' && typeof node.get === 'function') return unwrap(node.get())
  if (Array.isArray(node)) return node.map(unwrap)
  if (node !== null && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, unwrap(value)]))
  }
  return node
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/**
 * 内存 settings 服务（`ctx.settings`）。
 *
 * 构造参数（都挂在插件配置位上，cordis 直接透传）：
 * - `doc`: `{ [ns]: userValues }`，用户层已保存的值；
 * - `schemas`: `{ [ns]: Schema }`，命名空间的 Config schema（缺省 `Schema.any()`）；
 * - `base`: 部署层（组合层）值，只作用于 `namespace`；
 * - `namespace`: 单命名空间场景的 id，默认 `dsh-client-info`；
 * - `readOnly`: 只读存储（模拟 profile 不可写）。
 */
export class MemorySettings extends Service {
  constructor(ctx, options = {}) {
    super(ctx, 'settings')
    this.readOnly = options.readOnly === true
    this.namespace = options.namespace ?? DEFAULT_NS
    this.base = options.base ?? {}
    this.schemas = { ...(options.schemas ?? {}) }
    this.doc = {}
    for (const [ns, values] of Object.entries(options.doc ?? {})) this.doc[ns] = clone(values) ?? {}
    this.revisions = new Map()
    this.fibers = new Map()
    this.presentations = new Map()
    const seeded = this.doc[this.namespace] !== undefined
    if (!seeded && (Object.keys(this.base).length > 0 || this.schemas[this.namespace] !== undefined)) {
      this.doc[this.namespace] = {}
    }
  }

  /** 该命名空间的 schema；调用方没给就退化成任意值（生命周期测试只走 fiber 校验） */
  schemaOf(ns) {
    return this.schemas[ns] ?? this.schemas[this.namespace] ?? Schema.any()
  }

  /** 用户层 + 部署层合并后过 schema（含默认值） */
  effective(ns) {
    const base = ns === this.namespace ? this.base : {}
    return this.schemaOf(ns)({ ...base, ...(this.doc[ns] ?? {}) })
  }

  /** profile 是否可写 */
  get writable() {
    return !this.readOnly
  }

  /** 原生配置编辑器对应的文档路径（内存实现只用于展示） */
  get documentPath() {
    return '<memory>/profiles/default/cordis.patch.yml'
  }

  prepareDocument() {
    return Promise.resolve(this.documentPath)
  }

  /**
   * 插件声明「自带页面」（与真实服务同签名）。
   *
   * <p>真实实现返回 disposer 且同一 fiber 只能配置一次；这里顺手记下 fiber：
   * 后续写入要靠它把新配置推回插件。
   */
  configure(presentation = {}, owner = this.ctx.fiber) {
    const fiber = owner ?? this.ctx.fiber
    const ns = this.nsOf(fiber)
    this.fibers.set(ns, fiber)
    this.presentations ??= new Map()
    this.presentations.set(fiber, { ...presentation })
    // 首次配置时把已存配置写进插件已经持有的 volatile 引用：真实宿主里这笔值在
    // 加载时就已合并进 Config，内存实现得在拿到 fiber 之后补一次，否则插件永远
    // 看到组合层的空配置。放到微任务里，避开插件 apply 尚未返回的时刻。
    queueMicrotask(() => {
      this.push(ns)
    })
    return () => {
      this.presentations?.delete(fiber)
    }
  }

  /** fiber → 命名空间：优先插件名，其次唯一的 doc 键，最后退回默认命名空间 */
  nsOf(fiber) {
    const name = fiber?.name
    if (typeof name === 'string' && name !== '') {
      if (this.doc[name] !== undefined || this.schemas[name] !== undefined) return name
      if (name === this.namespace) return name
      const hit = Object.keys(this.doc).find((ns) => name.endsWith(ns))
      if (hit !== undefined) return hit
    }
    const keys = Object.keys(this.doc)
    return keys.length === 1 ? keys[0] : this.namespace
  }

  /** 读描述符：脱敏由服务自己做，桥和界面拿到的就是真实形状 */
  describe(options = {}) {
    return Object.keys(this.doc).map((ns) => {
      const schema = this.schemaOf(ns)
      const base = ns === this.namespace ? this.base : {}
      const value = schema({ ...base, ...(this.doc[ns] ?? {}) })
      const user = clone(this.doc[ns] ?? {})
      const revision = this.revisions.get(ns) ?? 0
      const presentation = [...(this.presentations ?? new Map()).values()].find((p) => p !== undefined)
      const descriptor = {
        ns,
        autoGenerate: presentation?.auto ?? true,
        schema: typeof schema.toJSON === 'function' ? schema.toJSON() : schema,
        revision,
        applies: 'live',
        value,
        base: schema(base),
        user,
      }
      if (options.redactSecrets === true) {
        const redacted = redactSecrets(schema, value)
        descriptor.value = redacted.value
        descriptor.secrets = redacted.secrets
        descriptor.base = redactSecrets(schema, descriptor.base).value
        descriptor.user = redactSecrets(schema, user).value
      }
      return descriptor
    })
  }

  /** 合并写入（对应 SettingsForms.update） */
  async update(ns, patch, expectedRevision) {
    return this.write(ns, (current) => ({ ...current, ...clone(patch) }), expectedRevision)
  }

  /** 整体替换（对应 SettingsForms.replace）：先回落部署层再覆盖 */
  async replace(ns, section, expectedRevision) {
    return this.write(ns, () => clone(section) ?? {}, expectedRevision)
  }

  /** 路径级读写（对应 SettingsForms.mutate）：`unset` 回落部署层 */
  async mutate(ns, ops, expectedRevision) {
    return this.write(
      ns,
      (current) => {
        const next = { ...current }
        for (const op of ops) {
          const [key] = op.path
          if (op.op === 'set') next[key] = clone(op.value)
          else delete next[key]
        }
        return next
      },
      expectedRevision,
      ops.map((op) => op.path),
    )
  }

  /**
   * 写入公共路径：校验 → 修订检查 → 落 doc → 推回插件。
   *
   * <p>顺序与真实实现一致：先过 schema（非法值直接抛），再比 revision
   * （过期抛 SettingsConflictError），最后才落盘。
   */
  async write(ns, change, expectedRevision, paths = []) {
    if (this.readOnly) throw new Error('settings profile 是只读的')
    for (const path of paths) {
      if (path.length > 1) throw new Error(`Config 字段 "${path.join('.')}" 不是单级字段`)
    }
    const current = { ...(this.doc[ns] ?? {}) }
    const next = change(current)
    // schema 校验：与真实 configEditor.edit 的失败路径一致
    this.schemaOf(ns)({ ...(ns === this.namespace ? this.base : {}), ...next })
    const revision = this.revisions.get(ns) ?? 0
    if (typeof expectedRevision === 'number' && expectedRevision !== revision) {
      throw new SettingsConflictError(ns, expectedRevision, revision)
    }
    this.doc[ns] = next
    this.revisions.set(ns, revision + 1)
    this.push(ns)
  }

  /**
   * 把合并后的配置原地写进插件持有的 volatile 引用，并广播 volatile 变更
   * （真实 loader 的行为）。非 volatile 字段运行时不可改，与真实语义一致跳过。
   */
  push(ns) {
    const fiber = this.fibers.get(ns)
    if (fiber === undefined) return
    const effective = unwrap(this.schemaOf(ns)({ ...(ns === this.namespace ? this.base : {}), ...(this.doc[ns] ?? {}) }))
    const live = fiber.effectiveConfig
    if (live !== undefined && live !== null) {
      for (const [key, value] of Object.entries(effective)) {
        const ref = live[key]
        if (isVolatile(ref)) {
          updateVolatile(ref, createVolatile(value))
        } else if (this.schemaOf(ns).dict?.[key]?.meta?.volatile) {
          // 宿主没给插件声明 Config 时 cordis 不会把字段包成 volatile 引用，
          // 此时插件拿到的是同一个普通对象，就地赋值即可（语义等价）。
          live[key] = value
        }
      }
    }
    this.ctx.emit('loader/volatile-update', ns)
  }
}

export default MemorySettings
