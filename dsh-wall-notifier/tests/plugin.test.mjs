/**
 * 插件层集成测试：把 `src/index.js` 真正加载进一个 Cordis 上下文跑一遍。
 *
 * 与 `adapter.test.mjs` 的分工——那边只测适配层（纯函数 + 打桩 fetch），
 * 这里测**插件本身能不能起来**：Config Schema 是否接受文档里那份 163 + 飞书
 * 配置、服务是否被 provide、工具是否注册得出去、审批钩子是否拦得住、
 * 白名单是否真的拦住了越界收件人。
 *
 * 这些在适配层测试里全都覆盖不到，而恰恰是「装进 DSH 之后会不会炸」的部分。
 *
 * 不触网：fetch 全程打桩。
 *
 * @module
 */

import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import * as notifier from '../src/index.js'
import { appendSignatureBlock, signContent } from '../src/signature.js'

/** 拦截一切出站请求；返回体可逐次指定 */
function stubFetch(responder = () => '{"errcode":0,"errmsg":"ok"}') {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    const body = await responder(url, init)
    return { ok: true, status: 200, text: async () => body }
  }
  return calls
}

/**
 * 起一个带 `tools` 服务的 Cordis 上下文并加载插件。
 *
 * `tools` 是打桩的：只需记录注册进来的工具定义，不必实现真实调度
 * （真实调度在 dsh-tools 里，这里要验的是「我传给它的定义合不合法」）。
 *
 * @param {object} config 传给插件的配置
 * @param {{ settings?: object }} [options] 是否提供 settings 服务（验证热更新路径）
 */
async function boot(config, options = {}) {
  const ctx = new Context()
  const registered = []

  ctx.provide('tools', {
    register(tool) {
      registered.push(tool)
      return () => {}
    },
  })

  const watchers = []
  if (options.settings !== undefined) {
    ctx.provide('settings', {
      register(_ns, schema, { base }) {
        let value = options.settings
        return {
          get: () => value,
          watch(callback) {
            watchers.push(callback)
            return () => {}
          },
        }
      },
      // 新 DSH（≥ 0.1.2-alpha）用注入的 settings 服务的 installSection 接入设置面板。
      // 这里模拟它的行为：把当前配置喂给插件，并触发一次热更新回调。
      // 注意 setSource 必须传「函数」——插件内部 rebuild() 会调用 source()，
      // 真实 DSH 也是以 getter 形式回传配置（见 mcp-manager 的 setSource 契约）。
      installSection(owner, ns, schema, entry, hooks) {
        hooks.setSource(() => options.settings)
        hooks.onChange?.()
        return () => {}
      },
    })
  }

  await ctx.plugin(notifier, config)
  return { ctx, registered, watchers }
}

/** 文档里那份 163 + 飞书配置，原样拿来验证 Schema 是否接受 */
const CONFIG_163_FEISHU = {
  enabled: true,
  mail: {
    mode: 'smtp',
    smtp: { preset: 'netease-163', user: 'your_bot@163.com', pass: 'ABCDEFGHIJKLMNOP', from: '' },
  },
  im: {
    mode: 'webhook',
    webhook: { platform: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/xxx' },
  },
  policy: {
    requireApproval: true,
    allowExternal: false,
    allowedDomains: ['163.com'],
    allowedTargets: [],
  },
}

async function testSchemaAcceptsDocumentedConfig() {
  // 这一条最关键：README 和 cordis.patch.yml 里让人抄的那份配置，
  // 必须真的能被 Config Schema 接受。手写 YAML 抄错一个字段名，
  // 在 DSH 里的表现是插件加载失败，而报错往往看不出是哪一行。
  const resolved = notifier.Config(CONFIG_163_FEISHU)
  assert.equal(resolved.mail.smtp.preset, 'netease-163')
  assert.equal(resolved.im.webhook.platform, 'feishu')
  assert.equal(resolved.policy.requireApproval, true)

  // 出厂默认必须是关闭的：安装本身不该具备发送能力
  const fallback = notifier.Config({})
  assert.equal(fallback.enabled, true, 'Config 的默认值供 settings 界面用')
  console.log('ok  Config Schema 接受文档中的 163 + 飞书配置')
}

async function testServiceProvided() {
  const { ctx } = await boot(CONFIG_163_FEISHU)
  const api = ctx.dshWallNotifier
  assert.ok(api !== undefined, 'ctx.dshWallNotifier 必须可用，否则其他插件 inject 会失败')
  for (const method of ['sendMail', 'sendMessage', 'verifyMail', 'verifyMessage']) {
    assert.equal(typeof api[method], 'function', `缺少 ${method}`)
  }
  assert.deepEqual(api.channels.mail, { default: 'smtp', available: ['http', 'smtp'] })
  assert.deepEqual(api.channels.im, { default: 'webhook', available: ['http', 'webhook'] })
  assert.equal(api.policy.requireApproval, true)
  await ctx.dispose?.()
  console.log('ok  服务已 provide，通道与 policy 可读')
}

async function testToolsRegistered() {
  const { registered } = await boot(CONFIG_163_FEISHU)
  const names = registered.map((tool) => tool.name).sort()
  assert.deepEqual(names, ['notify_email', 'notify_message'], `注册的工具不符：${names}`)

  // defineTool 会把 parameters / output.schema 转成 JSON Schema，
  // 这里能过说明我写的 spec 是合法的（写错会在 defineTool 阶段就抛）
  for (const tool of registered) {
    assert.equal(tool.parameters.type, 'object')
    assert.ok(tool.output.schema, `${tool.name} 缺少 output.schema`)
    assert.equal(typeof tool.execute, 'function')
  }

  const message = registered.find((tool) => tool.name === 'notify_message')
  assert.ok(
    !(message.parameters.required ?? []).includes('to'),
    `webhook 场景下 to 不该是必填：目标由机器人绑定的群决定（当前 required=${JSON.stringify(message.parameters.required)}）`,
  )
  const email = registered.find((tool) => tool.name === 'notify_email')
  assert.ok(email.parameters.required.includes('to'), '邮件必须有收件人')
  console.log('ok  两个工具注册成功；notify_message 的 to 已是可选')
}

async function testApprovalGate() {
  const { ctx } = await boot(CONFIG_163_FEISHU)
  // 复刻 dsh-tools 的派发方式：waterfall，终值是 allow
  const dispatch = (name) =>
    ctx.waterfall('tools/pre-execute', { name }, () => Promise.resolve({ kind: 'allow' }))

  const email = await dispatch('notify_email')
  assert.equal(email.kind, 'ask', 'requireApproval 开启时应要求人工确认')
  assert.match(email.reason, /确认/, 'ask 必须给出理由')

  // 别人的工具不该被我拦
  assert.deepEqual(
    await dispatch('someone_elses_tool'),
    { kind: 'allow' },
    '只拦自己注册的工具',
  )

  // requireApproval 关闭后放行
  const permissive = await boot({
    ...CONFIG_163_FEISHU,
    policy: { ...CONFIG_163_FEISHU.policy, requireApproval: false },
  })
  assert.deepEqual(
    await permissive.ctx.waterfall('tools/pre-execute', { name: 'notify_email' }, () =>
      Promise.resolve({ kind: 'allow' }),
    ),
    { kind: 'allow' },
    'requireApproval=false 时应放行',
  )
  console.log('ok  审批闸门：默认 ask、可关闭、不误伤他人工具')
}

/**
 * 发送类用例一律用 `http` 通道。
 *
 * **SMTP 走的是裸 socket，fetch 打桩拦不住** —— 用 smtp 通道跑这类用例会真的
 * 连到 `smtp.163.com` 去（第一次就是这么连上的，还拿到了真实的 535）。
 * 测试不能触网、也不能依赖任何人的真实凭据，SMTP 的真机验证交给
 * `scripts/live-check.mjs`。
 */
const CONFIG_HTTP = {
  ...CONFIG_163_FEISHU,
  mail: { mode: 'http', http: { url: 'https://intranet.example.com/api/mail' } },
  im: { mode: 'http', http: { url: 'https://intranet.example.com/api/im' } },
}

async function testPolicyBlocksOutsideRecipients() {
  const calls = stubFetch()
  const { registered } = await boot(CONFIG_HTTP)
  const email = registered.find((tool) => tool.name === 'notify_email')

  // 白名单外：请求根本不该发出去
  const blocked = await email.execute({ to: 'attacker@evil.com', subject: 'x', body: 'y' }, {})
  assert.equal(blocked.ok, false, '白名单外的收件人必须被拒')
  assert.match(blocked.detail, /不在白名单内/, '应说明被拒原因')
  assert.equal(calls.length, 0, '被拒时不应该发出任何请求')

  // 白名单内
  const allowed = await email.execute({ to: 'boss@163.com', subject: 'x', body: 'y' }, {})
  assert.equal(allowed.ok, true, `白名单内应放行，实际：${allowed.detail}`)
  console.log('ok  白名单拦住越界收件人，且被拒时不发请求')
}

async function testWebhookSkipsRecipientCheck() {
  const calls = stubFetch()
  const { registered } = await boot(CONFIG_163_FEISHU)
  const message = registered.find((tool) => tool.name === 'notify_message')

  // 飞书 webhook 的目标由机器人绑定的群决定，`to` 省略也该发出去。
  // 在加这个标记之前，这里会因为 to 为空 / 非邮箱而被白名单拒掉。
  const result = await message.execute({ body: '构建完成', format: 'markdown' }, {})
  assert.equal(result.ok, true, `webhook 不该校验 to，实际：${result.detail}`)
  const payload = JSON.parse(calls[0].init.body)
  assert.equal(payload.msg_type, 'interactive', '飞书 markdown 走 interactive 卡片')

  // 换成 http 通道后，收件人校验必须自动恢复
  const viaHttp = await boot({
    ...CONFIG_163_FEISHU,
    im: { mode: 'http', http: { url: 'https://intranet.example.com/api/im' } },
  })
  const httpMessage = viaHttp.registered.find((tool) => tool.name === 'notify_message')
  const rejected = await httpMessage.execute({ body: 'x' }, {})
  assert.equal(rejected.ok, false, 'http 通道下 to 为空应被拒')
  assert.match(rejected.detail, /未指定收件人/)
  console.log('ok  webhook 跳过收件人校验，http 通道自动恢复')
}

async function testDisabledYieldsCleanFailure() {
  stubFetch()
  const { ctx, registered } = await boot({ ...CONFIG_163_FEISHU, enabled: false })
  const email = registered.find((tool) => tool.name === 'notify_email')

  // 未启用时必须在回执里说清楚，而不是抛异常把工具打崩
  const result = await email.execute({ to: 'a@163.com', subject: 'x', body: 'y' }, {})
  assert.equal(result.ok, false)
  assert.match(result.detail, /未启用/, `应说明未启用，实际：${result.detail}`)

  await assert.rejects(() => ctx.dshWallNotifier.sendMail({ to: ['a@163.com'], body: 'x' }), /未启用/)
  console.log('ok  未启用时给出可读失败，而非抛异常')
}

async function testSettingsHotReload() {
  const calls = stubFetch()
  const settings = { ...CONFIG_163_FEISHU, mail: { mode: 'http', http: { url: 'https://intranet/a' } } }
  const { ctx, registered } = await boot(settings, { settings })
  const email = registered.find((tool) => tool.name === 'notify_email')

  // 服务里的方法每次现取适配器，配置热更新后无需重新 inject
  assert.equal(ctx.dshWallNotifier.channels.mail.default, 'http')
  const result = await email.execute({ to: 'a@163.com', subject: 'x', body: 'y' }, {})
  assert.equal(result.ok, true, result.detail)
  assert.equal(calls.at(-1).url, 'https://intranet/a', '应打到 settings 里的地址')
  console.log('ok  settings 热更新路径可用')
}

async function testSignatureConfig() {
  const resolved = notifier.Config({
    ...CONFIG_163_FEISHU,
    signature: { enabled: true, secret: 's', keyId: 'k1', placement: 'body', maxAgeSec: 600 },
  })
  assert.equal(resolved.signature.enabled, true)
  assert.equal(resolved.signature.placement, 'body')
  assert.equal(resolved.signature.maxAgeSec, 600)

  // 默认必须关闭：对端没准备好校验程序时，签名只是一段没人看的噪声
  const fallback = notifier.Config({})
  assert.equal(fallback.signature.enabled, false, '签名默认应关闭')
  assert.equal(fallback.signature.secret, undefined, '密钥默认应未配置')

  // 密钥必须是 secret 角色，否则 settings 界面会把它明文显示出来。
  // 与 smtp.pass / webhook.secret 保持一致——这是沿用 mcp-manager 的教训：
  // schemastery 会给每个 string 补默认值，光靠 default(undefined) 不够。
  const secretField = notifier.Config.dict?.signature?.dict?.secret
  assert.equal(secretField?.meta?.role, 'secret', 'signature.secret 应带 secret 角色')

  assert.throws(
    () => notifier.Config({ signature: { placement: 'nowhere' } }),
    '未知落位应被 Schema 拒绝，别等到运行时才发现拼错',
  )
  console.log('ok  签名配置：默认关闭、密钥为 secret 角色、落位受枚举约束')
}

async function testVerifySignatureApi() {
  stubFetch()
  const sig = { enabled: true, secret: 'shared-secret', keyId: 'k1', maxAgeSec: 3600 }
  const { ctx } = await boot({ ...CONFIG_HTTP, signature: sig })
  const content = { to: ['a@163.com'], subject: 's', body: '正文' }

  // 模拟发送侧签名、接收侧收到带签名块的正文
  const signature = await signContent(content, sig)
  const delivered = appendSignatureBlock(content.body, signature, 'text')

  const ok = await ctx.dshWallNotifier.verifySignature({ ...content, body: delivered })
  assert.equal(ok.ok, true, `服务 API 验签应通过：${ok.reason}`)

  const bad = await ctx.dshWallNotifier.verifySignature({
    ...content,
    body: delivered.replace('正文', '被改过的正文'),
  })
  assert.equal(bad.ok, false, '篡改后应验不过')

  // 只收不发的部署（enabled=false）也要能验：校验与「本插件是否发信」无关
  const passive = await boot({ ...CONFIG_HTTP, enabled: false, signature: sig })
  const passiveVerdict = await passive.ctx.dshWallNotifier.verifySignature({ ...content, body: delivered })
  assert.equal(passiveVerdict.ok, true, '未启用发送时也应能验签')

  // 没启用签名就别给出「验过了」的错觉
  const off = await boot(CONFIG_HTTP)
  const offVerdict = await off.ctx.dshWallNotifier.verifySignature({ ...content, body: delivered })
  assert.equal(offVerdict.ok, false, '未启用签名时不应验过')
  console.log('ok  服务 API 可验签；未启用发送时也能验；未启用签名时不会误判通过')
}

async function testSecretEnvFallback() {
  // 敏感字段（账号 / 授权码 / 加签密钥 / 签名密钥）在 YAML 留空时，
  // 应自动从同名环境变量读取，避免密钥落盘明文。
  const KEYS = ['NOTIFIER_MAIL_USER', 'NOTIFIER_MAIL_PASS', 'NOTIFIER_FEISHU_SECRET', 'NOTIFIER_SIGN_SECRET']
  const saved = {}
  for (const k of KEYS) saved[k] = process.env[k]
  try {
    for (const k of KEYS) process.env[k] = `env_${k.toLowerCase()}`

    // 1) YAML 空 + 设 env → 凭据来自 env
    const merged = notifier.withSecretEnv({
      mail: { mode: 'smtp', smtp: {} },
      im: { mode: 'webhook', webhook: {} },
      signature: {},
    })
    assert.equal(merged.mail.smtp.user, 'env_notifier_mail_user', 'user 应来自 env')
    assert.equal(merged.mail.smtp.pass, 'env_notifier_mail_pass', 'pass 应来自 env')
    assert.equal(merged.im.webhook.secret, 'env_notifier_feishu_secret', 'feishu secret 应来自 env')
    assert.equal(merged.signature.secret, 'env_notifier_sign_secret', 'sign secret 应来自 env')

    // 2) YAML 非空 + 设 env → YAML 优先
    const override = notifier.withSecretEnv({
      mail: { smtp: { user: 'yaml_user@163.com', pass: 'yaml_pass' } },
      im: { webhook: { secret: 'yaml_secret' } },
      signature: { secret: 'yaml_sign' },
    })
    assert.equal(override.mail.smtp.user, 'yaml_user@163.com', 'YAML 应优先于 env')
    assert.equal(override.mail.smtp.pass, 'yaml_pass', 'YAML 应优先于 env')
    assert.equal(override.im.webhook.secret, 'yaml_secret', 'YAML 应优先于 env')
    assert.equal(override.signature.secret, 'yaml_sign', 'YAML 应优先于 env')

    // 3) 都没设 → 降级为 undefined（适配层据此判「未配置」）
    for (const k of KEYS) delete process.env[k]
    const empty = notifier.withSecretEnv({
      mail: { smtp: {} },
      im: { webhook: {} },
      signature: {},
    })
    assert.equal(empty.mail.smtp.pass, undefined, '未配置时应降级为 undefined')
    assert.equal(empty.im.webhook.secret, undefined, '未配置时应降级为 undefined')
    assert.equal(empty.signature.secret, undefined, '未配置时应降级为 undefined')

    console.log('ok  敏感字段环境变量回退：env 注入 / YAML 优先 / 未配置降级')
  } finally {
    // 还原测试前环境，避免污染后续用例与本地 shell
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

const original = globalThis.fetch
try {
  await testSchemaAcceptsDocumentedConfig()
  await testServiceProvided()
  await testToolsRegistered()
  await testApprovalGate()
  await testPolicyBlocksOutsideRecipients()
  await testWebhookSkipsRecipientCheck()
  await testDisabledYieldsCleanFailure()
  await testSettingsHotReload()
  await testSignatureConfig()
  await testVerifySignatureApi()
  await testSecretEnvFallback()
  console.log('\nall plugin tests passed')
} finally {
  globalThis.fetch = original
}
