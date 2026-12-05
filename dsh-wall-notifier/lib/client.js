window.__ModuleLoader__.load({
  id: '@sduwall/dsh-wall-notifier',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const h = react.createElement

    // 桥前缀，与服务端 src/ui-server.js 保持一致：
    //   GET  /dsh-wall-notifier/api/config   (读，脱敏)
    //   PUT  /dsh-wall-notifier/api/config   (合并保存)
    //   POST /dsh-wall-notifier/api/test     (发测试信/消息)
    //   GET  /dsh-wall-notifier/api/verify   (通道自检，不发消息)
    // 不走官方 settings RPC：其 WEB_SETTINGS_NAMESPACES 白名单硬编码，
    // 第三方插件命名空间一律被拒（settings-not-exposed）。
    const BRIDGE_PREFIX = '/dsh-wall-notifier/api'

    // ---------------------------------------------------------- 桥调用
    async function callBridge(path, body) {
      try {
        const response = await fetch(BRIDGE_PREFIX + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body ?? {}),
        })
        if (!response.ok) {
          return { ok: false, code: 'http-error', message: 'HTTP ' + response.status }
        }
        return await response.json()
      } catch (error) {
        return {
          ok: false,
          code: 'unreachable',
          message: error instanceof Error ? error.message : String(error),
        }
      }
    }

    // 服务端业务失败带 error，网络/HTTP 失败带 message，取到哪个用哪个
    function reasonOf(result, fallback) {
      return result.error ?? result.message ?? fallback
    }

    // ---------------------------------------------------------- 提示条策略
    // 同时保留的最大条数，超出后丢弃最旧的一条，避免反复操作后堆成一堵墙
    const NOTICE_MAX = 2
    // 自动消失时长：失败信息需要更多阅读时间，成功信息一扫即过
    const NOTICE_TTL = { success: 3200, error: 6000 }
    const noticeTtl = (kind) => NOTICE_TTL[kind] ?? NOTICE_TTL.error

    // ---------------------------------------------------------- 样式
    const border = '1px solid var(--dsh-color-border, rgba(128,128,128,0.35))'
    const labelStyle = { display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 6 }
    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '7px 10px',
      borderRadius: 6,
      border,
      background: 'var(--dsh-color-bg-input, transparent)',
      color: 'inherit',
      fontSize: 13,
      fontFamily: 'inherit',
    }
    const textareaStyle = { ...inputStyle, minHeight: 64, fontFamily: 'var(--dsh-font-mono, monospace)', resize: 'vertical' }
    // <select> 需显式背景/前景色，避免深色主题下浅字压白底
    const selectStyle = {
      ...inputStyle,
      background: 'var(--dsh-color-bg-input, var(--dsh-color-bg-elevated, #1e1e1e))',
      color: 'var(--dsh-color-text, inherit)',
      appearance: 'none',
      backgroundImage:
        "url(\"data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath d='M2.5 4.5L6 8l3.5-3.5' fill='none' stroke='%23888' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E\")",
      backgroundRepeat: 'no-repeat',
      backgroundPosition: 'right 9px center',
      backgroundSize: '12px 12px',
      paddingRight: 28,
      cursor: 'pointer',
    }
    const optionStyle = {
      background: 'var(--dsh-color-bg-elevated, var(--dsh-color-bg, #1e1e1e))',
      color: 'var(--dsh-color-text, #e8e8e8)',
    }
    const hintStyle = { margin: '5px 0 0', fontSize: 12, opacity: 0.65, lineHeight: 1.5 }
    const rowStyle = { marginBottom: 14 }
    const codeStyle = {
      fontFamily: 'var(--dsh-font-mono, monospace)',
      fontSize: 12,
      background: 'var(--dsh-color-bg-code, rgba(128,128,128,0.12))',
      padding: '1px 5px',
      borderRadius: 4,
    }

    function button(text, options) {
      const disabled = options.disabled === true
      const primary = options.primary === true
      return h(
        'button',
        {
          type: 'button',
          key: options.key,
          disabled,
          onClick: options.onClick,
          style: {
            padding: primary ? '7px 16px' : '5px 12px',
            borderRadius: 6,
            border: primary ? 'none' : border,
            cursor: disabled ? 'default' : 'pointer',
            opacity: disabled ? 0.5 : 1,
            background: primary ? 'var(--dsh-color-accent, #2f6fed)' : 'transparent',
            color: primary ? '#fff' : 'inherit',
            fontSize: 13,
            fontWeight: primary ? 600 : 500,
            fontFamily: 'inherit',
          },
        },
        text,
      )
    }

    /**
     * 顶部 Tab 条。邮件/消息/策略等区块内容多且互不相干，全铺开会让用户
     * 一次面对四五十个字段；分 Tab 后每次只看当前关心的一组。
     */
    function tabBar(tabs, active, onPick) {
      return h(
        'div',
        {
          style: {
            display: 'flex',
            gap: 2,
            marginBottom: 16,
            borderBottom: border,
            flexWrap: 'wrap',
          },
        },
        ...tabs.map((tab) => {
          const on = tab.id === active
          return h(
            'button',
            {
              key: tab.id,
              type: 'button',
              onClick: () => onPick(tab.id),
              style: {
                padding: '7px 14px',
                border: 'none',
                borderBottom: on
                  ? '2px solid var(--dsh-color-accent, #2f6fed)'
                  : '2px solid transparent',
                marginBottom: -1,
                background: 'transparent',
                color: on ? 'var(--dsh-color-accent, #2f6fed)' : 'inherit',
                opacity: on ? 1 : 0.7,
                cursor: 'pointer',
                fontSize: 13,
                fontWeight: on ? 600 : 500,
                fontFamily: 'inherit',
              },
            },
            tab.label,
          )
        }),
      )
    }

    function badge(text, tone) {
      return h(
        'span',
        {
          style: {
            fontSize: 11,
            fontWeight: 500,
            padding: '1px 6px',
            borderRadius: 4,
            border: '1px solid currentColor',
            opacity: 0.75,
            color:
              tone === 'error'
                ? 'var(--dsh-color-danger, #d64545)'
                : tone === 'success'
                ? 'var(--dsh-color-success, #2e8b57)'
                : 'inherit',
          },
        },
        text,
      )
    }

    // ---------------------------------------------------------- 表单值互转
    /** 多行文本 -> 字符串数组（每行一个，空行忽略） */
    function parseLines(text) {
      return String(text ?? '')
        .split(/\n/)
        .map((line) => line.trim())
        .filter((line) => line !== '')
    }

    /** 字符串数组 -> 多行文本 */
    function formatLines(arr) {
      if (!Array.isArray(arr)) return ''
      return arr.join('\n')
    }

    /**
     * 判断某个 secret 位置是否已配置。桥回来的 secrets 是
     * [{ path:[...], set:bool }]，不含任何密钥明文，正是我们要的。
     */
    function isSecretSet(secrets, path) {
      const target = path.join(' ')
      const hit = (secrets ?? []).find(
        (item) => Array.isArray(item?.path) && item.path.join(' ') === target,
      )
      return hit?.set === true
    }

    /** 配置 -> 表单草稿（缺字段回落到 schema 默认） */
    function toDraft(config) {
      const c = config ?? {}
      const mail = c.mail ?? {}
      const smtp = mail.smtp ?? {}
      const mhttp = mail.http ?? {}
      const im = c.im ?? {}
      const webhook = im.webhook ?? {}
      const ihttp = im.http ?? {}
      const policy = c.policy ?? {}
      const sig = c.signature ?? {}
      return {
        enabled: c.enabled !== false,
        mailMode: mail.mode === 'smtp' ? 'smtp' : 'http',
        smtpPreset: smtp.preset ?? 'custom',
        smtpHost: smtp.host ?? '',
        smtpPort: smtp.port == null ? '' : String(smtp.port),
        // 三态：未配置(undefined) = auto，表示回落预设，不能读成 off
        smtpSecure: smtp.secure == null ? 'auto' : smtp.secure ? 'on' : 'off',
        smtpUser: smtp.user ?? '',
        smtpPass: '',
        smtpFrom: smtp.from ?? '',
        mailHttpUrl: mhttp.url ?? '',
        mailHttpToken: '',
        mailDefault: formatLines(mail.defaultRecipients),
        imMode: im.mode === 'webhook' ? 'webhook' : 'http',
        imHttpUrl: ihttp.url ?? '',
        imHttpToken: '',
        webhookPlatform: webhook.platform ?? 'wecom',
        webhookUrl: webhook.url ?? '',
        webhookSecret: '',
        imDefault: formatLines(im.defaultRecipients),
        requireApproval: policy.requireApproval !== false,
        allowExternal: policy.allowExternal === true,
        allowedDomains: formatLines(policy.allowedDomains),
        allowedTargets: formatLines(policy.allowedTargets),
        sigEnabled: sig.enabled === true,
        sigSecret: '',
      }
    }

    /**
     * 表单草稿 -> 提交给桥的 config 对象。
     *
     * 服务端的 PUT 会深合并到 settings 并自动剔除空串密钥（stripEmptySecrets），
     * 这里再额外处理：port / secure 想「回落预设」时写 null——深合并无法删除已有
     * 键，字段省略只会保留旧值，写 null 才能让 adapter 的 `?? preset` 生效。
     * 密钥框留空 = 保持不变；非密钥框留空 = 显式清空。
     */
    function draftToPayload(draft) {
      const mail = {
        mode: draft.mailMode,
        smtp: {
          preset: draft.smtpPreset,
          host: draft.smtpHost,
          user: draft.smtpUser,
          from: draft.smtpFrom,
        },
        http: {
          url: draft.mailHttpUrl,
        },
        defaultRecipients: parseLines(draft.mailDefault),
      }
      mail.smtp.port = draft.smtpPort === '' ? null : Number(draft.smtpPort)
      mail.smtp.secure = draft.smtpSecure === 'auto' ? null : draft.smtpSecure === 'on'
      if (draft.smtpPass !== '') mail.smtp.pass = draft.smtpPass
      if (draft.mailHttpToken !== '') mail.http.token = draft.mailHttpToken

      const im = {
        mode: draft.imMode,
        webhook: {
          platform: draft.webhookPlatform,
          url: draft.webhookUrl,
        },
        http: {
          url: draft.imHttpUrl,
        },
        defaultRecipients: parseLines(draft.imDefault),
      }
      if (draft.webhookSecret !== '') im.webhook.secret = draft.webhookSecret
      if (draft.imHttpToken !== '') im.http.token = draft.imHttpToken

      const policy = {
        requireApproval: draft.requireApproval,
        allowExternal: draft.allowExternal,
        allowedDomains: parseLines(draft.allowedDomains),
        allowedTargets: parseLines(draft.allowedTargets),
      }

      const signature = { enabled: draft.sigEnabled }
      if (draft.sigSecret !== '') signature.secret = draft.sigSecret

      return {
        enabled: draft.enabled,
        mail,
        im,
        policy,
        signature,
      }
    }

    /** 单行文本输入 */
    function field(label, key, draft, set, options) {
      return h(
        'div',
        { key, style: rowStyle },
        h('label', { style: labelStyle }, label),
        h('input', {
          style: inputStyle,
          type: options?.type ?? 'text',
          disabled: options?.disabled === true,
          placeholder: options?.placeholder,
          value: draft[key],
          onChange: (event) => set(key, event.target.value),
        }),
        options?.hint === undefined ? undefined : h('p', { style: hintStyle }, options.hint),
      )
    }

    /** 多行文本输入 */
    function textareaField(label, key, draft, set, options) {
      return h(
        'div',
        { key, style: rowStyle },
        h('label', { style: labelStyle }, label),
        h('textarea', {
          style: textareaStyle,
          rows: options?.rows ?? 3,
          disabled: options?.disabled === true,
          placeholder: options?.placeholder,
          value: draft[key],
          onChange: (event) => set(key, event.target.value),
        }),
        options?.hint === undefined ? undefined : h('p', { style: hintStyle }, options.hint),
      )
    }

    /** 下拉选择 */
    function selectField(label, key, draft, set, choices, options) {
      return h(
        'div',
        { key, style: rowStyle },
        h('label', { style: labelStyle }, label),
        h(
          'select',
          {
            style: selectStyle,
            disabled: options?.disabled === true,
            value: draft[key],
            onChange: (event) => set(key, event.target.value),
          },
          ...choices.map(([value, text]) =>
            h('option', { key: value, style: optionStyle, value }, text),
          ),
        ),
        options?.hint === undefined ? undefined : h('p', { style: hintStyle }, options.hint),
      )
    }

    /** 勾选开关 */
    function toggleField(label, key, draft, set, options) {
      return h(
        'label',
        {
          key,
          style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14, cursor: 'pointer' },
        },
        h('input', {
          type: 'checkbox',
          checked: draft[key] === true,
          disabled: options?.disabled === true,
          onChange: (event) => set(key, event.target.checked),
        }),
        h('span', { style: { fontSize: 13 } }, label),
      )
    }

    // ------------------------------------------------------------ 主面板
    function NotifierSection() {
      const [status, setStatus] = react.useState('loading')
      const [tab, setTab] = react.useState('mail')
      const [draft, setDraft] = react.useState({})
      const [secrets, setSecrets] = react.useState([])
      const [writable, setWritable] = react.useState(true)
      const [notices, setNotices] = react.useState([])
      const [busy, setBusy] = react.useState({ save: false, verify: false, test: false })
      const [verifyResult, setVerifyResult] = react.useState(undefined)

      const set = (key, value) => setDraft((d) => ({ ...d, [key]: value }))

      // 定时器句柄按 "id:bornAt" 存放，由下面的 effect 与 notices 单向同步
      const noticeTimers = react.useRef(new Map())

      const dismissNotice = react.useCallback((id) => {
        setNotices((list) => list.filter((n) => n.id !== id))
      }, [])

      // 纯函数式更新，不在 updater 里做副作用（StrictMode 会重复调用 updater）
      const pushNotice = react.useCallback((entry) => {
        const bornAt = Date.now()
        setNotices((list) => {
          // 同类同文案的重复操作只累加计数并续期，不新增一条
          const index = list.findIndex((n) => n.kind === entry.kind && n.text === entry.text)
          if (index >= 0) {
            const next = list.slice()
            next[index] = { ...next[index], count: next[index].count + 1, bornAt }
            return next
          }
          const next = [...list, { id: bornAt + Math.random(), count: 1, bornAt, ...entry }]
          // 超出上限时淘汰最旧的，避免反复操作后堆成一堵墙
          return next.length > NOTICE_MAX ? next.slice(next.length - NOTICE_MAX) : next
        })
      }, [])

      // 让存活的定时器集合始终等于当前 notices：新条目起表，消失的条目回收
      react.useEffect(() => {
        const timers = noticeTimers.current
        const alive = new Set()
        for (const n of notices) {
          const key = n.id + ':' + n.bornAt
          alive.add(key)
          if (timers.has(key)) continue
          timers.set(
            key,
            setTimeout(() => {
              timers.delete(key)
              dismissNotice(n.id)
            }, noticeTtl(n.kind)),
          )
        }
        for (const [key, timer] of timers) {
          if (alive.has(key)) continue
          clearTimeout(timer)
          timers.delete(key)
        }
      }, [notices, dismissNotice])

      // 卸载时清空，避免对已卸载组件 setState
      react.useEffect(
        () => () => {
          for (const timer of noticeTimers.current.values()) clearTimeout(timer)
          noticeTimers.current.clear()
        },
        [],
      )

      const reload = react.useCallback(async () => {
        const r = await callBridge('/config')
        if (r.ok) {
          setStatus('ready')
          setDraft(toDraft(r.config))
          setSecrets(r.secrets ?? [])
          setWritable(r.writable !== false)
        } else {
          setStatus('unavailable')
        }
      }, [])

      react.useEffect(() => {
        void reload()
      }, [reload])

      const save = async () => {
        setBusy((b) => ({ ...b, save: true }))
        try {
          const r = await callBridge('/config', draftToPayload(draft))
          if (r.ok) {
            setSecrets(r.secrets ?? [])
            pushNotice({ kind: 'success', text: '已保存，配置已热更新' })
            await reload()
          } else {
            pushNotice({ kind: 'error', text: reasonOf(r, '保存被拒绝') })
          }
        } finally {
          setBusy((b) => ({ ...b, save: false }))
        }
      }

      const verify = async () => {
        setBusy((b) => ({ ...b, verify: true }))
        try {
          const r = await callBridge('/verify')
          setVerifyResult(r)
        } finally {
          setBusy((b) => ({ ...b, verify: false }))
        }
      }

      const test = async (channel) => {
        setBusy((b) => ({ ...b, test: true }))
        try {
          const r = await callBridge('/test', { channel })
          if (r.ok) pushNotice({ kind: 'success', text: channel === 'im' ? '测试消息已发送' : '测试邮件已发送' })
          else pushNotice({ kind: 'error', text: reasonOf(r, '测试发送失败') })
        } finally {
          setBusy((b) => ({ ...b, test: false }))
        }
      }

      if (status === 'loading') {
        return h('div', { style: { padding: 16, opacity: 0.7 } }, '正在读取通知配置…')
      }
      if (status === 'unavailable') {
        return h(
          'div',
          { style: { padding: 16 } },
          h('p', { style: { margin: '0 0 8px', fontWeight: 600 } }, '暂时无法读取通知配置'),
          h(
            'p',
            { style: { ...hintStyle, marginTop: 0 } },
            '本面板通过回环地址的桥（/dsh-wall-notifier/api）读写配置；若通过远程地址访问 GUI 或宿主未启用 webServer，请改用 $DSH_HOME/settings.yaml 编辑。',
          ),
        )
      }

      /** 区块容器 */
      const sectionCard = (title, key, children) =>
        h(
          'div',
          { key, style: { border, borderRadius: 8, padding: 14, marginBottom: 16 } },
          h('p', { style: { margin: '0 0 12px', fontSize: 13, fontWeight: 600 } }, title),
          ...children,
        )

      const secretPlaceholder = (...path) =>
        isSecretSet(secrets, path) ? '已配置，留空则保持不变' : '未配置'

      const mailFields =
        draft.mailMode === 'smtp'
          ? [
              selectField('服务商预设', 'smtpPreset', draft, set, [
                ['custom', 'custom（自定义）'],
                ['netease-163', 'netease-163（网易 163）'],
                ['qq', 'qq（QQ 邮箱）'],
                ['gmail', 'gmail（Gmail）'],
              ]),
              field('SMTP 主机', 'smtpHost', draft, set, { placeholder: 'smtp.163.com', hint: '选非 custom 预设时可留空，回落到预设值' }),
              field('端口', 'smtpPort', draft, set, { type: 'number', placeholder: '留空回落预设' }),
              selectField(
                '加密方式（secure）',
                'smtpSecure',
                draft,
                set,
                [
                  ['auto', 'auto（跟随预设，推荐）'],
                  ['on', 'on（隐式 TLS，端口 465）'],
                  ['off', 'off（STARTTLS/明文，端口 587 或 25）'],
                ],
                { hint: '必须与端口匹配：465 要 on，587/25 要 off；不确定就选 auto' },
              ),
              field('认证账号（发件人账号）', 'smtpUser', draft, set, { placeholder: 'user@163.com', hint: '即 NOTIFIER_MAIL_USER' }),
              field('授权码', 'smtpPass', draft, set, { placeholder: secretPlaceholder('mail', 'smtp', 'pass'), hint: '网易/QQ/Gmail 用授权码或应用专用密码，不是登录密码' }),
              field('默认发件人 from', 'smtpFrom', draft, set, { placeholder: 'bot@163.com', hint: '仅 SMTP 模式生效；163 等要求与认证账号一致' }),
            ]
          : [
              field('网关地址', 'mailHttpUrl', draft, set, { placeholder: 'http://127.0.0.1:8080/send' }),
              field('网关令牌', 'mailHttpToken', draft, set, { placeholder: secretPlaceholder('mail', 'http', 'token') }),
            ]

      const imFields =
        draft.imMode === 'webhook'
          ? [
              selectField('群机器人平台', 'webhookPlatform', draft, set, [
                ['wecom', '企业微信 wecom'],
                ['dingtalk', '钉钉 dingtalk'],
                ['feishu', '飞书 feishu'],
              ]),
              field('Webhook 地址', 'webhookUrl', draft, set, { placeholder: 'https://.../webhook?key=xxx' }),
              field('加签密钥', 'webhookSecret', draft, set, { placeholder: secretPlaceholder('im', 'webhook', 'secret'), hint: '飞书/钉钉加签密钥；企业微信通常无需' }),
            ]
          : [
              field('网关地址', 'imHttpUrl', draft, set, { placeholder: 'http://127.0.0.1:8080/notify' }),
              field('网关令牌', 'imHttpToken', draft, set, { placeholder: secretPlaceholder('im', 'http', 'token') }),
            ]

      const policyFields = [
        toggleField('模型调用前需人工确认', 'requireApproval', draft, set),
        toggleField('放行白名单外的收件人', 'allowExternal', draft, set),
        textareaField('允许的收件人域名', 'allowedDomains', draft, set, { rows: 2, placeholder: '163.com\nexample.com', hint: '每行一个域名，仅允许发往这些域' }),
        textareaField('允许的收件人清单', 'allowedTargets', draft, set, { rows: 2, placeholder: '@alice\n@bot', hint: '每行一个收件人（群/@用户），与域名白名单取并集' }),
      ]

      const tabs = [
        { id: 'mail', label: '邮件通道' },
        { id: 'im', label: '消息通道' },
        { id: 'policy', label: '收件人策略' },
        { id: 'signature', label: '出站签名' },
      ]

      const tabPanels = {
        mail: [
          selectField('通道模式', 'mailMode', draft, set, [
            ['http', 'http（自建网关）'],
            ['smtp', 'smtp（直连邮箱）'],
          ]),
          ...mailFields,
          textareaField('默认收件人', 'mailDefault', draft, set, { rows: 2, placeholder: 'alice@163.com\nbob@example.com', hint: '调用方未传 to 时回落到此；每行一个' }),
        ],
        im: [
          selectField('通道模式', 'imMode', draft, set, [
            ['http', 'http（自建网关）'],
            ['webhook', 'webhook（群机器人）'],
          ]),
          ...imFields,
          textareaField('默认收件人', 'imDefault', draft, set, { rows: 2, placeholder: '@alice\n@bot', hint: '调用方未传 to 时回落到此；每行一个' }),
        ],
        policy: policyFields,
        signature: [
          toggleField('开启内容签名', 'sigEnabled', draft, set),
          draft.sigEnabled
            ? field('签名密钥', 'sigSecret', draft, set, { placeholder: secretPlaceholder('signature', 'secret') })
            : undefined,
        ],
      }

      return h(
        'div',
        { style: { padding: '4px 0 16px', maxWidth: 760 } },
        h(
          'p',
          { style: { margin: '0 0 16px', fontSize: 13, opacity: 0.75, lineHeight: 1.6 } },
          '配置本插件发送邮件与消息的通道、发件人/收件人与白名单。保存后热更新，无需重启 DSH。',
        ),
        writable
          ? undefined
          : h('p', { style: { ...hintStyle, opacity: 0.9, marginBottom: 12 } }, '当前配置为只读，界面修改无法保存。'),
        h(
          'div',
          { style: { display: 'flex', gap: 10, marginBottom: 16, flexWrap: 'wrap' } },
          button('保存', { primary: true, disabled: !writable || busy.save, onClick: () => void save() }),
          button(busy.verify ? '自检中…' : '运行自检', { disabled: busy.verify, onClick: () => void verify() }),
          // 测试发送跟着当前 Tab 走：在消息 Tab 点「发送测试邮件」会让人以为发错了通道
          tab === 'im'
            ? button(busy.test ? '发送中…' : '发送测试消息', { disabled: busy.test, onClick: () => void test('im') })
            : button(busy.test ? '发送中…' : '发送测试邮件', { disabled: busy.test, onClick: () => void test('mail') }),
        ),
        notices.length === 0
          ? undefined
          : h(
              'div',
              { role: 'status', 'aria-live': 'polite', style: { margin: '0 0 14px', display: 'grid', gap: 6 } },
              ...notices.map((n) =>
                h(
                  'p',
                  {
                    key: n.id,
                    style: {
                      margin: 0,
                      fontSize: 13,
                      lineHeight: 1.6,
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 8,
                      color:
                        n.kind === 'error'
                          ? 'var(--dsh-color-danger, #d64545)'
                          : n.kind === 'success'
                          ? 'var(--dsh-color-success, #2e8b57)'
                          : 'inherit',
                    },
                  },
                  h('span', undefined, n.text),
                  // 重复操作折叠为 ×N，避免同一句话刷屏
                  n.count > 1
                    ? h(
                        'span',
                        {
                          style: {
                            flexShrink: 0,
                            fontSize: 11,
                            padding: '0 5px',
                            borderRadius: 8,
                            border: '1px solid currentColor',
                            opacity: 0.75,
                          },
                        },
                        '×' + n.count,
                      )
                    : undefined,
                  h(
                    'button',
                    {
                      type: 'button',
                      title: '关闭',
                      'aria-label': '关闭提示',
                      onClick: () => dismissNotice(n.id),
                      style: { marginLeft: 'auto', border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', opacity: 0.6, padding: 0, fontSize: 14 },
                    },
                    '×',
                  ),
                ),
              ),
            ),
        toggleField('启用本插件', 'enabled', draft, set),
        tabBar(tabs, tab, setTab),
        sectionCard(tabs.find((t) => t.id === tab)?.label ?? '', tab, tabPanels[tab] ?? []),
        verifyResult === undefined
          ? undefined
          : h(
              'div',
              { style: { marginBottom: 14, fontSize: 12, opacity: 0.8 } },
              h('p', { style: { margin: '0 0 4px' } }, '自检结果：'),
              h('span', undefined, '邮件通道 '),
              verifyResult.mail?.ok ? badge('ok', 'success') : badge('未配置/失败', 'error'),
              h('span', undefined, '　消息通道 '),
              verifyResult.im?.ok ? badge('ok', 'success') : badge('未配置/失败', 'error'),
              verifyResult.mail?.error ? h('p', { style: { ...hintStyle, color: 'var(--dsh-color-danger, #d64545)' } }, 'mail: ' + verifyResult.mail.error) : undefined,
              verifyResult.im?.error ? h('p', { style: { ...hintStyle, color: 'var(--dsh-color-danger, #d64545)' } }, 'im: ' + verifyResult.im.error) : undefined,
            ),
        h(
          'p',
          { style: { ...hintStyle, marginTop: 16 } },
          '密钥字段保存后不回显，界面只显示是否已配置；普通字段会明文展示，请勿把密钥填到非密钥框。',
        ),
      )
    }

    // ------------------------------------------------------------ 注册进设置面板
    function apply(ctx) {
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'dsh-wall-notifier',
            order: 30,
            label: () => '通知 (Wall Notifier)',
          },
          NotifierSection,
        ),
      )
    }

    exports.inject = ['slots']
    exports.apply = apply
    exports.NotifierSection = NotifierSection
    exports.BRIDGE_PREFIX = BRIDGE_PREFIX
    exports.toDraft = toDraft
    exports.draftToPayload = draftToPayload
    exports.isSecretSet = isSecretSet
    return module.exports
  },
})
