/**
 * 工具层：把发送能力注册成大模型可调用的工具。
 *
 * 与服务层（`ctx.dshWallNotifier`）共用同一套适配与校验逻辑——工具只是给模型的
 * 一个外壳，绝不绕开 policy。工具名统一带 `notify_` 前缀，便于按前缀归组，
 * 也避免与宿主内置工具撞名（注册撞名会直接失败）。
 *
 * @module
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { checkRecipients, parseRecipients } from './policy.js'

/** 两个工具的返回契约：成功与否 + 一句人话结论 */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true, description: '是否发送成功' },
    detail: { type: 'string', description: '接口回执或失败原因' },
  },
}

/** 把返回结果渲染给模型看。失败也要说清原因，否则模型会重试一个注定失败的动作 */
function renderResult(kind) {
  return (_args, value) => [
    {
      type: 'text',
      text: value.ok
        ? `${kind}已发送。${value.detail ?? ''}`.trim()
        : `${kind}发送失败：${value.detail ?? '未知原因'}`,
    },
  ]
}

/**
 * 执行一次发送：解析收件人 → 过白名单 → 打适配器。
 *
 * 失败一律转成 `{ ok: false, detail }` 而不是抛出——工具结果要能直接给模型看，
 * 「发送失败：授权码错误」比一条堆栈有用得多。这里只吞**发送过程**的异常，
 * 校验逻辑本身写错（比如白名单配置读不出来）同样会被转成人话，但那属于配置问题，
 * detail 里会写清。刻意不让失败伪装成成功。
 */
async function perform(send, kind, args, exec, { checkTarget = () => true } = {}) {
  const to = parseRecipients(args.to)
  try {
    // 目标固定的通道（群机器人 webhook）跳过校验：目标由配置决定，
    // 模型传什么都改不了，校验只在白名单里多塞一个占位符，没有安全收益。
    // 换成 http 通道后这里会自动恢复校验。
    //
    // 传函数而不是布尔值，是为了把「通道还没建起来」这类错误也纳入下面的
    // try —— 否则未启用时抛出的异常会逃出这里，变成工具崩溃而非一条失败回执。
    if (await checkTarget()) {
      if (to.length === 0) return { ok: false, detail: '未指定收件人' }
      const verdict = checkRecipients(to, args.policy)
      if (!verdict.ok) return { ok: false, detail: verdict.reason }
    }
    const result = await send(
      { to, subject: args.subject, body: args.body, format: args.format },
      { signal: exec?.signal },
    )
    // 实际生效的格式可能与请求的不同（目标平台不支持时降级），
    // 只在不一致时提示，避免每封邮件都多一句废话
    const requested = args.format === undefined ? 'text' : args.format
    const actual = result.format ?? requested
    const note = actual === requested ? '' : `（请求 ${requested}，实际按 ${actual} 发送）`
    return { ok: true, detail: `${result.detail ?? ''}${note}` }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 构造工具定义。
 *
 * @param {object} deps
 * @param {(req: object, options?: object) => Promise<{ ok: boolean, detail?: string }>} deps.sendMail
 * @param {(req: object, options?: object) => Promise<{ ok: boolean, detail?: string }>} deps.sendMessage
 * @param {() => object} deps.policy 读取当前 policy（配置可能热更新，故用函数而非快照）
 * @param {() => Promise<boolean>} deps.messageTargetChecked
 *   消息通道的目标是否由 `to` 决定（群机器人 webhook 为 false，此时 `to` 可省略）。
 *   用函数而非快照：配置热更新后通道可能已经换了。
 * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition[]}
 */
export function defineNotifierTools({ sendMail, sendMessage, policy, messageTargetChecked }) {
  const email = defineTool({
    name: 'notify_email',
    description:
      '发送邮件到指定收件人。收件人必须是白名单内的地址或域名。' +
      '多个收件人用逗号分隔。发送不可撤销，执行前需用户确认。',
    parameters: {
      to: {
        type: 'string',
        required: true,
        description: '收件人邮箱，多个用逗号分隔',
      },
      subject: {
        type: 'string',
        required: true,
        description: '邮件主题',
      },
      body: {
        type: 'string',
        required: true,
        description: '邮件正文',
      },
      format: {
        type: 'string',
        description: '正文格式：text（默认）或 html。markdown 会按纯文本原样发送，不渲染',
      },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: renderResult('邮件'),
    },
    async execute(args, exec) {
      return perform(sendMail, 'email', { ...args, policy: policy() }, exec)
    },
  })

  const message = defineTool({
    name: 'notify_message',
    description:
      '发送即时消息到群组或用户。发送不可撤销，执行前需用户确认。' +
      '若配置为群机器人 webhook，目标由机器人绑定的群决定，to 可省略且不影响发送目标；' +
      '若为自建 http 接口，to 必填且必须在白名单内。',
    parameters: {
      to: {
        type: 'string',
        description:
          '接收目标：群标识、userid 或邮箱，多个用逗号分隔。' +
          '群机器人 webhook 通道下可省略（目标由配置决定）',
      },
      subject: {
        type: 'string',
        description: '消息标题，可省略',
      },
      body: {
        type: 'string',
        required: true,
        description: '消息正文',
      },
      format: {
        type: 'string',
        description: '正文格式：text（默认）或 markdown。html 在群机器人上会被降级为纯文本',
      },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: renderResult('消息'),
    },
    async execute(args, exec) {
      return perform(
        sendMessage,
        'message',
        { ...args, policy: policy() },
        exec,
        { checkTarget: messageTargetChecked },
      )
    },
  })

  return [email, message]
}
