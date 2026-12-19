window.__ModuleLoader__.load({
  id: '@sduwall/dsh-client-info',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const h = react.createElement

    /**
     * 配置桥前缀，与宿主侧 src/settings-bridge.js 保持一致。
     * 走自建路由的原因：DSH 官方 settings RPC 的命名空间白名单
     * （dsh-host-apiproxy 的 WEB_SETTINGS_NAMESPACES）是硬编码的，
     * 第三方插件命名空间一律被拒（settings-not-exposed）。
     */
    const BRIDGE_PREFIX = '/api/dsh-client-info'

    /** 调用桥路由；网络/解析失败统一转成 { ok:false } 而不抛出 */
    async function callBridge(path, body) {
      try {
        const response = await fetch(`${BRIDGE_PREFIX}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        })
        if (!response.ok) {
          return { ok: false, code: 'http-error', message: `HTTP ${response.status}` }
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

    /** 文本输入框字段定义（顺序即渲染顺序）。
     *  `group: 'oidc'` 的字段读写配置里的嵌套 `oidc` 段（点分路径），
     *  其余为顶层扁平字段。 */
    const TEXT_FIELDS = [
      {
        key: 'serverUrl',
        label: '服务端地址',
        placeholder: 'http://dsh-manager:8080',
        hint: 'dsh-manager 后端地址，不含 /api/v1/... 路径',
      },
      {
        key: 'oidc.issuer',
        group: 'oidc',
        label: 'OIDC 签发方（issuer）',
        placeholder: 'http://127.0.0.1:9000',
        hint: 'OIDC IdP 地址，从其 /.well-known/openid-configuration 拉取发现文档',
      },
      {
        key: 'oidc.clientId',
        group: 'oidc',
        label: 'OIDC 客户端 ID',
        placeholder: 'wall-harness-desk',
        hint: '已注册的公开客户端 ID（PKCE 公开客户端，无 secret）',
      },
      {
        key: 'oidc.username',
        group: 'oidc',
        label: 'OIDC 登录账号',
        placeholder: '选填',
        hint: '命令行 / 无界面场景下用于口令直登换取令牌；留空则不上报',
      },
      {
        key: 'clientId',
        label: '客户端标识（MAC）',
        placeholder: '留空自动探测本机 MAC',
        hint: '后端要求为硬件 MAC 地址；留空时自动探测，一般无需填写',
      },
      { key: 'userId', label: '用户 ID', placeholder: '选填' },
      { key: 'userName', label: '用户名', placeholder: '选填' },
      { key: 'department', label: '部门', placeholder: '选填' },
      { key: 'tenantId', label: '租户 ID', placeholder: '选填' },
      {
        key: 'clientVersion',
        label: '客户端版本',
        placeholder: '留空取插件版本',
        hint: '留空时自动使用插件自身版本号',
      },
    ]

    /** 数值输入框字段定义 */
    const NUMBER_FIELDS = [
      { key: 'heartbeatInterval', label: '心跳间隔（秒）', min: 10, hint: '最小 10，建议与后端 heartbeat-interval 一致' },
      { key: 'requestTimeout', label: '请求超时（毫秒）', min: 100 },
      { key: 'maxAttempts', label: '最大尝试次数', min: 1, max: 10 },
      { key: 'retryBaseDelay', label: '重试退避基数（毫秒）', min: 0 },
      { key: 'windowGraceSec', label: '窗口宽限期（秒）', min: 1, max: 600, hint: 'window 模式下，最后一个页面关闭后等多久才判定下线（防止刷新页面造成误报）' },
    ]

    /** 凭据字段：secret，永不回传原文，只显示「已配置 / 未配置」。
     *  `group: 'oidc'` 的字段属于嵌套 `oidc` 段。 */
    const SECRET_FIELDS = [
      {
        key: 'oidc.password',
        group: 'oidc',
        label: 'OIDC 登录密码',
        hint: '口令直登所用密码，永不落盘，磁盘仅保存 refresh_token。留空保存表示不修改已存值。',
      },
      {
        key: 'apiKey',
        label: 'API Key（审计用）',
        hint: '仅作为上报字段落库审计，不参与鉴权。留空保存表示不修改已存值。',
      },
    ]

    /** 共用样式（客户端 UI 主题变量由宿主提供，缺失时给出可读的兜底） */
    const labelStyle = { display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 6 }
    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '7px 10px',
      borderRadius: 6,
      border: '1px solid var(--dsh-color-border, rgba(128,128,128,0.35))',
      background: 'var(--dsh-color-bg-input, transparent)',
      color: 'inherit',
      fontSize: 13,
      fontFamily: 'inherit',
    }
    const hintStyle = { margin: '5px 0 0', fontSize: 12, opacity: 0.65, lineHeight: 1.5 }
    const rowStyle = { marginBottom: 14 }
    // 原生 select 的下拉弹层不受页面暗色主题影响：浅色系统主题下弹层是白底，
    // 而 option 文字沿用页面临色（inherit）就会看不见。这里给 option 显式配色，
    // 让未选中项在弹层里也有暗底 + 浅字，始终可读。
    const optionStyle = {
      backgroundColor: 'var(--dsh-color-bg-input, #2a2a2a)',
      color: 'var(--dsh-color-text, #e6e6e6)',
    }

    /** 事件通知：可勾选的事件（键与宿主侧 NOTIFY_EVENTS 对应） */
    const NOTIFY_EVENT_FIELDS = [
      { key: 'login', label: '客户端上线（LOGIN 上报成功）' },
      { key: 'heartbeat', label: '每次心跳成功（建议关闭，5 分钟一封会刷屏）' },
      { key: 'close', label: '客户端下线（CLOSE 上报成功）' },
      { key: 'failure', label: '上报失败（连续失败达阈值后告警）' },
    ]

    /** 通知配置的默认值，与宿主 Schema 默认值保持一致，用于渲染缺失字段 */
    const NOTIFY_DEFAULTS = {
      enabled: false,
      events: { login: true, heartbeat: false, close: true, failure: true },
      channel: 'mail',
      failureStreak: 2,
      minIntervalSec: 300,
      subjectPrefix: '[DSH]',
      mail: { to: [] },
      im: { to: [] },
    }

    /** 按点分路径读取（如 `events.login`）；缺失返回 undefined */
    function readPath(obj, path) {
      return path.split('.').reduce((acc, key) => (acc === undefined || acc === null ? undefined : acc[key]), obj)
    }

    /** 按点分路径深拷贝写入 */
    function setPath(target, path, value) {
      const keys = path.split('.')
      const last = keys.pop()
      const node = keys.reduce((acc, key) => {
        if (typeof acc[key] !== 'object' || acc[key] === null) acc[key] = {}
        return acc[key]
      }, target)
      node[last] = value
      return target
    }

    /** 把收件人文本拆成列表（同时接受逗号 / 分号 / 换行） */
    function parseList(value) {
      return String(value ?? '')
        .split(/[\n,;；]/)
        .map((item) => item.trim())
        .filter((item) => item !== '')
    }

    /**
     * 把一组「点分路径 → 值」合并进当前通知配置。
     *
     * 收件人与数值字段在这里统一归一化：界面上永远是字符串，
     * 落库必须是 Schema 声明的数组 / 数字。
     */
    function applyNotifyPatch(base, patch) {
      const next = JSON.parse(JSON.stringify(base ?? {}))
      for (const [path, raw] of Object.entries(patch)) {
        if (path === 'mail.to' || path === 'im.to') {
          setPath(next, path, parseList(raw))
          continue
        }
        if (path === 'failureStreak' || path === 'minIntervalSec') {
          const parsed = Number(raw)
          if (!Number.isFinite(parsed)) throw new Error('必须是数字')
          setPath(next, path, parsed)
          continue
        }
        setPath(next, path, raw)
      }
      return next
    }

    /**
     * 事件通知配置面板。
     *
     * 通知配置在 settings 里是**单个嵌套字段** `notify`，而配置桥只允许
     * 按一级字段名写入，所以每次修改都是「读整块 → 改一处 → 写回整块」。
     * 开关类改动即时写入（点一下就生效），文本框类统一点保存。
     */
    function NotifyPanel({ value, revision, writable, onNotice, onSaved }) {
      const [drafts, setDrafts] = react.useState({})
      const [saving, setSaving] = react.useState(false)
      const [testing, setTesting] = react.useState(false)

      const current = value?.notify ?? {}
      const read = (path) => {
        if (path in drafts) return drafts[path]
        const actual = readPath(current, path)
        return actual === undefined ? readPath(NOTIFY_DEFAULTS, path) : actual
      }
      const setDraft = (path, raw) => {
        onNotice(undefined)
        setDrafts((prev) => ({ ...prev, [path]: raw }))
      }

      /** 写回整块 notify；patch 为「点分路径 → 值」 */
      const mutate = async (patch) => {
        let next
        try {
          next = applyNotifyPatch(current, patch)
        } catch (error) {
          onNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
          return false
        }
        const response = await callBridge('/mutate', {
          ops: [{ op: 'set', path: ['notify'], value: next }],
          expectedRevision: revision,
        })
        if (response.ok) {
          setDrafts({})
          await onSaved()
          return true
        }
        onNotice({ kind: 'error', text: response.message ?? '保存被拒绝' })
        return false
      }

      /** 开关：立即写入 */
      const toggle = async (path, nextValue) => {
        await mutate({ [path]: nextValue })
      }

      const save = async () => {
        setSaving(true)
        await mutate(drafts)
        setSaving(false)
      }

      /** 发一条测试通知（宿主发起，凭据不出本机） */
      const sendTest = async () => {
        setTesting(true)
        onNotice(undefined)
        const response = await callBridge('/notify-test')
        setTesting(false)
        if (!response.ok) {
          onNotice({ kind: 'error', text: response.message ?? '测试通知失败' })
          return
        }
        const result = response.value
        onNotice({
          kind: result.ok ? 'success' : 'error',
          text: result.ok
            ? `${result.message ?? '已发送'}（通道：${result.channel ?? '-'}）`
            : `发送失败：${result.message ?? '未知原因'}`,
        })
      }

      const dirty = Object.keys(drafts).length > 0
      const enabled = read('enabled') === true
      const channel = read('channel')

      // 不再自带分隔线与标题：本面板现在独占「事件通知」tab，
      // 外层标签页已给出标题，重复一次反而显得像两个区块。
      return h(
        'div',
        { style: { opacity: enabled ? 1 : 0.9 } },
        h(
          'p',
          { style: { margin: '0 0 12px', fontSize: 12, opacity: 0.7, lineHeight: 1.6 } },
          '在客户端上线、下线或上报失败时，通过 dsh-wall-notifier 插件发送邮件或消息。',
          '需要已安装并配置好 dsh-wall-notifier；总开关关闭时不发送任何通知。',
        ),
        // 总开关
        h(
          'div',
          { style: { ...rowStyle, display: 'flex', alignItems: 'center', gap: 8 } },
          h('input', {
            type: 'checkbox',
            id: 'dsh-client-info-notify-enabled',
            checked: enabled,
            disabled: !writable,
            onChange: (event) => void toggle('enabled', event.target.checked),
          }),
          h(
            'label',
            {
              htmlFor: 'dsh-client-info-notify-enabled',
              style: { fontSize: 13, fontWeight: 600 },
            },
            '启用事件通知',
          ),
        ),
        // 事件勾选
        h(
          'div',
          { style: { ...rowStyle, marginLeft: 2 } },
          h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 6, opacity: 0.8 } }, '触发事件'),
          ...NOTIFY_EVENT_FIELDS.map((field) =>
            h(
              'div',
              { key: field.key, style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 } },
              h('input', {
                type: 'checkbox',
                id: `dsh-client-info-notify-${field.key}`,
                checked: read(`events.${field.key}`) === true,
                disabled: !writable || !enabled,
                onChange: (event) => void toggle(`events.${field.key}`, event.target.checked),
              }),
              h(
                'label',
                {
                  htmlFor: `dsh-client-info-notify-${field.key}`,
                  style: { fontSize: 13 },
                },
                field.label,
              ),
            ),
          ),
        ),
        // 通道
        h(
          'div',
          { style: rowStyle },
          h('label', { style: labelStyle }, '发送通道'),
          h(
            'select',
            {
              style: { ...inputStyle, maxWidth: 220 },
              disabled: !writable || !enabled,
              value: channel,
              onChange: (event) => void toggle('channel', event.target.value),
            },
            h('option', { value: 'mail', style: optionStyle }, '邮件'),
            h('option', { value: 'im', style: optionStyle }, '消息（企微 / 钉钉 / 飞书）'),
            h('option', { value: 'both', style: optionStyle }, '两者都发'),
          ),
          h(
            'p',
            { style: hintStyle },
            '具体通道（SMTP / HTTP 接口 / 群机器人）在 dsh-wall-notifier 的设置里配置。',
          ),
        ),
        // 邮件收件人
        h(
          'div',
          { style: rowStyle },
          h('label', { style: labelStyle }, '邮件收件人'),
          h('input', {
            type: 'text',
            style: inputStyle,
            disabled: !writable,
            placeholder: '留空则使用 dsh-wall-notifier 的默认收件人',
            value: read('mail.to').join(', '),
            onChange: (event) => setDraft('mail.to', event.target.value),
          }),
          h('p', { style: hintStyle }, '多个地址用逗号分隔'),
        ),
        // 消息收件人
        h(
          'div',
          { style: rowStyle },
          h('label', { style: labelStyle }, '消息接收目标'),
          h('input', {
            type: 'text',
            style: inputStyle,
            disabled: !writable,
            placeholder: '群机器人通道下可留空（目标由机器人绑定）',
            value: read('im.to').join(', '),
            onChange: (event) => setDraft('im.to', event.target.value),
          }),
        ),
        // 主题前缀
        h(
          'div',
          { style: rowStyle },
          h('label', { style: labelStyle }, '主题前缀'),
          h('input', {
            type: 'text',
            style: inputStyle,
            disabled: !writable,
            placeholder: '[DSH]',
            value: read('subjectPrefix'),
            onChange: (event) => setDraft('subjectPrefix', event.target.value),
          }),
        ),
        // 连续失败阈值
        h(
          'div',
          { style: rowStyle },
          h('label', { style: labelStyle }, '连续失败几次才告警'),
          h('input', {
            type: 'number',
            min: 1,
            style: inputStyle,
            disabled: !writable,
            value: read('failureStreak'),
            onChange: (event) => setDraft('failureStreak', event.target.value),
          }),
          h('p', { style: hintStyle }, '避免网络偶发抖动就发信；默认 2 次'),
        ),
        // 最小间隔
        h(
          'div',
          { style: rowStyle },
          h('label', { style: labelStyle }, '同类事件最小间隔（秒）'),
          h('input', {
            type: 'number',
            min: 0,
            style: inputStyle,
            disabled: !writable,
            value: read('minIntervalSec'),
            onChange: (event) => setDraft('minIntervalSec', event.target.value),
          }),
          h('p', { style: hintStyle }, '同一事件的两次通知之间的冷却时间；0 表示不限制'),
        ),
        // 操作区
        h(
          'div',
          { style: { display: 'flex', gap: 10, alignItems: 'center' } },
          h(
            'button',
            {
              type: 'button',
              disabled: !dirty || saving || !writable,
              onClick: () => void save(),
              style: {
                padding: '7px 16px',
                borderRadius: 6,
                border: 'none',
                cursor: !dirty || saving || !writable ? 'default' : 'pointer',
                opacity: !dirty || saving || !writable ? 0.5 : 1,
                background: 'var(--dsh-color-accent, #2f6fed)',
                color: '#fff',
                fontSize: 13,
                fontWeight: 600,
              },
            },
            saving ? '保存中…' : '保存通知设置',
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: testing,
              onClick: () => void sendTest(),
              style: {
                padding: '7px 14px',
                borderRadius: 6,
                cursor: testing ? 'default' : 'pointer',
                opacity: testing ? 0.6 : 1,
                border: '1px solid var(--dsh-color-border, rgba(128,128,128,0.4))',
                background: 'transparent',
                color: 'inherit',
                fontSize: 13,
              },
            },
            testing ? '发送中…' : '发送测试通知',
          ),
          dirty ? h('span', { style: { fontSize: 12, opacity: 0.7 } }, '有未保存的修改') : undefined,
        ),
        h(
          'p',
          { style: { ...hintStyle, marginTop: 10 } },
          '「发送测试通知」会真的发出一条消息，用于验证通道与收件人；它不受总开关限制，',
          '但自动事件（上线 / 心跳 / 下线 / 失败）严格受上面的开关与冷却时间约束。',
        ),
      )
    }

    /** secrets 条目路径归一为点分串：嵌套字段 path 为数组（如 ['oidc','password']），
     *  兼容旧夹具的扁平 `key` 字段。 */
    function secretPath(item) {
      const path = item?.path
      return Array.isArray(path) ? path.join('.') : (path ?? item?.key)
    }

    /** 判断 secrets 列表中某字段（点分 key，如 `oidc.password`）是否已配置 */
    function isSecretSet(secrets, key) {
      const hit = (secrets ?? []).find((item) => secretPath(item) === key)
      return hit?.set === true
    }

    /** 客户端上报配置 section */
    function ClientInfoSection() {
      const [state, setState] = react.useState({ status: 'loading' })
      const [drafts, setDrafts] = react.useState({})
      const [saving, setSaving] = react.useState(false)
      const [notice, setNotice] = react.useState(undefined)
      const [probing, setProbing] = react.useState(false)
      // 当前标签页。必须与其余 useState 一起声明在**所有提前 return 之前**：
      // loading / unavailable 两个分支会中途返回，若把它写在后面，
      // 状态从 loading 切到 ready 时 Hook 数量会突然变多，触发 React #310 整块白屏。
      const [tab, setTab] = react.useState('basic')
      const [retrying, setRetrying] = react.useState(false)

      /** 拉取当前配置（脱敏视图） */
      const reload = react.useCallback(async () => {
        const response = await callBridge('/describe')
        if (response.ok) {
          setState({
            status: 'ready',
            value: response.value.value ?? {},
            user: response.value.user ?? {},
            secrets: response.value.secrets ?? [],
            revision: response.value.revision,
            writable: response.writable !== false,
            // 宿主顺带回传的互斥状态（是否被客户端上报挡住）
            coexist: response.runtime?.coexist,
          })
        } else {
          setState({ status: 'unavailable', message: response.message, code: response.code })
        }
      }, [])

      react.useEffect(() => {
        void reload()
      }, [reload])

      if (state.status === 'loading') {
        return h('div', { style: { padding: 16, opacity: 0.7 } }, '正在读取配置…')
      }
      if (state.status === 'unavailable') {
        return h(
          'div',
          { style: { padding: 16 } },
          h('p', { style: { margin: '0 0 8px', fontWeight: 600 } }, '暂时无法读取配置'),
          h(
            'p',
            { style: { margin: 0, opacity: 0.75, fontSize: 13, lineHeight: 1.6 } },
            state.message ?? '未知原因',
            h('br'),
            '配置界面仅在本机（回环地址）浏览器中可用；若通过远程地址访问 GUI，请改用 $DSH_HOME/settings.yaml 编辑。',
          ),
        )
      }

      const effective = state.value
      /** 嵌套 oidc 段的点分路径前缀 */
      const OIDC_PREFIX = 'oidc.'
      const readDraft = (key) => {
        if (key in drafts) return drafts[key]
        if (key.startsWith(OIDC_PREFIX)) {
          return readPath(effective.oidc ?? {}, key.slice(OIDC_PREFIX.length)) ?? ''
        }
        return effective[key] ?? ''
      }
      const setDraft = (key, value) => {
        setNotice(undefined)
        setDrafts((prev) => ({ ...prev, [key]: value }))
      }
      const dirty = Object.keys(drafts).length > 0

      /** 保存：只提交真正改动过的字段。
       *  配置桥只接受单级字段路径，oidc 段作为整块对象整体写回（与 notify 同款）。 */
      const save = async () => {
        setSaving(true)
        setNotice(undefined)
        const ops = []
        const oidcDrafts = []
        for (const [key, raw] of Object.entries(drafts)) {
          if (key.startsWith(OIDC_PREFIX)) {
            oidcDrafts.push([key, raw])
            continue
          }
          const isSecret = SECRET_FIELDS.some((field) => field.key === key)
          const isNumber = NUMBER_FIELDS.some((field) => field.key === key)
          // 凭据留空表示「不修改」，不能写空串把已存密码清掉
          if (isSecret && raw === '') continue
          if (isNumber) {
            if (raw === '') {
              ops.push({ op: 'unset', path: [key] })
              continue
            }
            const parsed = Number(raw)
            if (!Number.isFinite(parsed)) {
              setSaving(false)
              setNotice({ kind: 'error', text: `「${key}」必须是数字` })
              return
            }
            ops.push({ op: 'set', path: [key], value: parsed })
            continue
          }
          // 文本字段清空 → 移除覆盖，回落到部署默认值
          if (raw === '') ops.push({ op: 'unset', path: [key] })
          else ops.push({ op: 'set', path: [key], value: raw })
        }
        if (oidcDrafts.length > 0) {
          const nextOidc = JSON.parse(JSON.stringify(effective.oidc ?? {}))
          let touched = false
          for (const [key, raw] of oidcDrafts) {
            const sub = key.slice(OIDC_PREFIX.length)
            const isSecret = sub === 'password'
            // 密码留空保持不变，不覆盖已存值
            if (isSecret && raw === '') continue
            if (raw === '') delete nextOidc[sub]
            else nextOidc[sub] = raw
            touched = true
          }
          if (touched) ops.push({ op: 'set', path: ['oidc'], value: nextOidc })
        }
        if (ops.length === 0) {
          setSaving(false)
          setDrafts({})
          setNotice({ kind: 'info', text: '没有需要保存的修改' })
          return
        }
        const response = await callBridge('/mutate', { ops, expectedRevision: state.revision })
        setSaving(false)
        if (response.ok) {
          setDrafts({})
          setNotice({ kind: 'success', text: '已保存并立即生效（无需重启）' })
          await reload()
        } else {
          // 校验失败/修订冲突：保留草稿让用户修正，并刷新出最新值
          setNotice({ kind: 'error', text: response.message ?? '保存被拒绝' })
          if (response.code === 'rejected') await reload()
        }
      }

      /** 开关：enabled / reportOnClose / reportOnlineDuration 立即写入 */
      const toggle = async (key, next) => {
        setNotice(undefined)
        const response = await callBridge('/mutate', {
          ops: [{ op: 'set', path: [key], value: next }],
          expectedRevision: state.revision,
        })
        if (response.ok) await reload()
        else setNotice({ kind: 'error', text: response.message ?? '保存被拒绝' })
      }

      /** 测试连接：用已保存的配置由宿主发起真实上报 */
      const probe = async () => {
        setProbing(true)
        setNotice(undefined)
        const response = await callBridge('/probe')
        setProbing(false)
        if (!response.ok) {
          setNotice({ kind: 'error', text: response.message ?? '测试连接失败' })
          return
        }
        const result = response.value
        setNotice({
          kind: result.reachable ? 'success' : 'error',
          text: result.reachable
            ? `${result.message}（clientId=${result.clientId}，本机 IP=${result.userIp}）`
            : `${result.message}${result.code === undefined ? '' : `（业务码 ${result.code}）`}`,
        })
      }

      /** 冲突解除后重新对账：让宿主立刻重新检测并建立会话，不必重启 DSH */
      const retryCoexist = async () => {
        setRetrying(true)
        setNotice(undefined)
        const response = await callBridge('/coexist-retry', {})
        setRetrying(false)
        if (response.ok) {
          setNotice({ kind: 'success', text: '检测通过，本插件已恢复上报' })
        } else {
          setNotice({
            kind: 'error',
            text: response.coexist?.message ?? response.message ?? '仍未检测通过',
          })
        }
        await reload()
      }

      const overriddenBadge = (key) => {
        const hit = key.startsWith(OIDC_PREFIX)
          ? readPath(state.user?.oidc ?? {}, key.slice(OIDC_PREFIX.length)) !== undefined
          : key in (state.user ?? {})
        return hit
          ? h(
              'span',
              {
                style: {
                  marginLeft: 6,
                  fontSize: 11,
                  fontWeight: 500,
                  opacity: 0.6,
                  padding: '1px 5px',
                  borderRadius: 4,
                  border: '1px solid currentColor',
                },
              },
              '已覆盖',
            )
          : undefined
      }

      const readOnlyNotice = state.writable
        ? undefined
        : h(
            'p',
            { style: { ...hintStyle, opacity: 0.9 } },
            '当前配置存储为只读，界面修改无法保存。',
          )

      // 复用按钮样式，避免每个 tab 的保存/放弃/测试连接按钮重复定义
      const saveBtnStyle = {
        padding: '7px 16px',
        borderRadius: 6,
        border: 'none',
        background: 'var(--dsh-color-accent, #2f6fed)',
        color: '#fff',
        fontSize: 13,
        fontWeight: 600,
      }
      const ghostBtnStyle = {
        padding: '7px 14px',
        borderRadius: 6,
        border: '1px solid var(--dsh-color-border, rgba(128,128,128,0.4))',
        background: 'transparent',
        color: 'inherit',
        fontSize: 13,
      }

      /** 保存 / 放弃 / 测试连接 操作行，基础配置与上报参数两个 tab 共用 */
      const renderActionRow = (withProbe) =>
        h(
          'div',
          { style: { display: 'flex', gap: 10, alignItems: 'center', marginTop: 18 } },
          h(
            'button',
            {
              type: 'button',
              disabled: !dirty || saving || !state.writable,
              onClick: () => void save(),
              style: {
                ...saveBtnStyle,
                cursor: !dirty || saving || !state.writable ? 'default' : 'pointer',
                opacity: !dirty || saving || !state.writable ? 0.5 : 1,
              },
            },
            saving ? '保存中…' : '保存',
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: !dirty || saving,
              onClick: () => {
                setDrafts({})
                setNotice(undefined)
              },
              style: {
                ...ghostBtnStyle,
                cursor: !dirty || saving ? 'default' : 'pointer',
                opacity: !dirty || saving ? 0.5 : 1,
              },
            },
            '放弃修改',
          ),
          withProbe
            ? h(
                'button',
                {
                  type: 'button',
                  disabled: probing,
                  onClick: () => void probe(),
                  style: {
                    ...ghostBtnStyle,
                    cursor: probing ? 'default' : 'pointer',
                    opacity: probing ? 0.6 : 1,
                  },
                },
                probing ? '测试中…' : '测试连接',
              )
            : undefined,
          dirty
            ? h('span', { style: { fontSize: 12, opacity: 0.7 } }, '有未保存的修改')
            : undefined,
        )

      // 把原本很长的单页拆成三个 tab：基础配置 / 上报参数 / 事件通知
      // （tab 状态在函数顶部与其他 Hook 一起声明，勿挪到此处）
      const TAB_DEFS = [
        { key: 'basic', label: '基础配置' },
        { key: 'advanced', label: '上报参数' },
        { key: 'notify', label: '事件通知' },
      ]
      const tabBarStyle = {
        display: 'flex',
        gap: 4,
        marginBottom: 18,
        borderBottom: '1px solid var(--dsh-color-border, rgba(128,128,128,0.25))',
      }

      /**
       * 与 Wall Harness Desk 客户端的共存提示。
       *
       * 宿主在 describe 里回传 runtime.coexist：
       * - blocked=true：客户端正在向同一后端上报，本插件已暂停 → 红色阻塞块 + 重新检测；
       * - 其余情况：黄色常驻提醒，告诉用户两套实现只该留一套。
       */
      const coexist = state.coexist
      const coexistNotice =
        coexist?.blocked === true
          ? h(
              'div',
              {
                style: {
                  margin: '0 0 16px',
                  padding: '10px 12px',
                  fontSize: 12,
                  lineHeight: 1.7,
                  borderRadius: 6,
                  background: 'var(--dsh-color-danger-bg, rgba(220,38,38,0.10))',
                  border: '1px solid var(--dsh-color-danger-border, rgba(220,38,38,0.45))',
                },
              },
              h('p', { style: { margin: '0 0 6px', fontSize: 13, fontWeight: 600 } }, '本插件已暂停上报：与客户端上报冲突'),
              h('p', { style: { margin: '0 0 6px' } }, coexist.message),
              h(
                'p',
                { style: { margin: '0 0 8px', opacity: 0.75 } },
                `客户端配置：${coexist.clientPath || '未检测到'}（会话上报 → ${coexist.clientBaseUrl || '未知后端'}）`,
                h('br'),
                '同一后端只能有一路上报：请二选一。关闭客户端那一路后点「重新检测」，本插件会立刻建立会话。',
              ),
              h(
                'button',
                {
                  type: 'button',
                  disabled: retrying,
                  onClick: () => void retryCoexist(),
                  style: {
                    padding: '5px 12px',
                    fontSize: 12,
                    cursor: retrying ? 'default' : 'pointer',
                    opacity: retrying ? 0.5 : 1,
                  },
                },
                retrying ? '检测中…' : '重新检测',
              ),
            )
          : h(
              'p',
              {
                style: {
                  margin: '0 0 16px',
                  padding: '8px 10px',
                  fontSize: 12,
                  lineHeight: 1.6,
                  borderRadius: 6,
                  background: 'var(--dsh-color-warning-bg, rgba(255,193,7,0.12))',
                  border: '1px solid var(--dsh-color-warning-border, rgba(255,193,7,0.35))',
                },
              },
              '启用本插件后，请在 Wall Harness Desk「设置 → 云端」关闭「上报在线会话」：',
              '客户端与本插件都会发 LOGIN / 心跳 / CLOSE，同时开会把同一台机器算成两条在线会话。',
              '该开关与「发送匿名使用遥测」相互独立，关闭它不影响 /api/v1/track 埋点。',
            )

      return h(
        'div',
        { style: { padding: '4px 0 16px', maxWidth: 620 } },
        h(
          'p',
          { style: { margin: '0 0 16px', fontSize: 13, opacity: 0.75, lineHeight: 1.6 } },
          '把本机 DSH 的登录、心跳与关闭事件上报到 dsh-manager 服务端。',
          '所有修改保存后立即生效，无需重启 DSH。',
        ),
        readOnlyNotice,
        coexistNotice,
        // 标签栏：把原本很长的单页拆成三栏
        h(
          'div',
          { style: tabBarStyle },
          ...TAB_DEFS.map((def) =>
            h(
              'button',
              {
                key: def.key,
                type: 'button',
                onClick: () => setTab(def.key),
                style: {
                  padding: '8px 14px',
                  fontSize: 13,
                  fontWeight: tab === def.key ? 600 : 400,
                  cursor: 'pointer',
                  border: 'none',
                  background: 'transparent',
                  color: tab === def.key ? 'var(--dsh-color-accent, #2f6fed)' : 'inherit',
                  opacity: tab === def.key ? 1 : 0.7,
                  borderBottom:
                    tab === def.key
                      ? '2px solid var(--dsh-color-accent, #2f6fed)'
                      : '2px solid transparent',
                  marginBottom: -1,
                },
              },
              def.label,
            ),
          ),
        ),
        // Tab 1：基础配置（启用开关 + 凭据 + 身份/连接文本字段）
        tab === 'basic' &&
          h(
            'div',
            { style: { marginTop: 16 } },
            // 总开关
            h(
              'div',
              { style: { ...rowStyle, display: 'flex', alignItems: 'center', gap: 8 } },
              h('input', {
                type: 'checkbox',
                id: 'dsh-client-info-enabled',
                checked: effective.enabled !== false,
                disabled: !state.writable,
                onChange: (event) => void toggle('enabled', event.target.checked),
              }),
              h(
                'label',
                { htmlFor: 'dsh-client-info-enabled', style: { fontSize: 13, fontWeight: 600 } },
                '启用上报',
                overriddenBadge('enabled'),
              ),
            ),
            // 凭据
            ...SECRET_FIELDS.map((field) =>
              h(
                'div',
                { key: field.key, style: rowStyle },
                h(
                  'label',
                  { style: labelStyle },
                  field.label,
                  h(
                    'span',
                    { style: { marginLeft: 6, fontWeight: 500, opacity: 0.6, fontSize: 12 } },
                    isSecretSet(state.secrets, field.key) ? '· 已配置' : '· 未配置',
                  ),
                ),
                h('input', {
                  type: 'password',
                  autoComplete: 'new-password',
                  style: inputStyle,
                  disabled: !state.writable,
                  placeholder: isSecretSet(state.secrets, field.key) ? '留空则保持不变' : '尚未配置',
                  value: drafts[field.key] ?? '',
                  onChange: (event) => setDraft(field.key, event.target.value),
                }),
                h('p', { style: hintStyle }, field.hint),
              ),
            ),
            // 文本字段
            ...TEXT_FIELDS.map((field) =>
              h(
                'div',
                { key: field.key, style: rowStyle },
                h('label', { style: labelStyle }, field.label, overriddenBadge(field.key)),
                h('input', {
                  type: 'text',
                  style: inputStyle,
                  disabled: !state.writable,
                  placeholder: field.placeholder,
                  value: readDraft(field.key),
                  onChange: (event) => setDraft(field.key, event.target.value),
                }),
                field.hint === undefined ? undefined : h('p', { style: hintStyle }, field.hint),
              ),
            ),
            renderActionRow(true),
          ),
        // Tab 2：上报参数（关闭/时长开关 + 心跳与重试数值）
        tab === 'advanced' &&
          h(
            'div',
            { style: { marginTop: 16 } },
            // 关闭时上报
            h(
              'div',
              { style: { ...rowStyle, display: 'flex', alignItems: 'center', gap: 8 } },
              h('input', {
                type: 'checkbox',
                id: 'dsh-client-info-close',
                checked: effective.reportOnClose !== false,
                disabled: !state.writable,
                onChange: (event) => void toggle('reportOnClose', event.target.checked),
              }),
              h(
                'label',
                { htmlFor: 'dsh-client-info-close', style: { fontSize: 13, fontWeight: 600 } },
                '关闭 DSH 时上报下线',
                overriddenBadge('reportOnClose'),
              ),
            ),
            // 是否上报真实在线时长
            h(
              'div',
              { style: { ...rowStyle, display: 'flex', alignItems: 'center', gap: 8 } },
              h('input', {
                type: 'checkbox',
                id: 'dsh-client-info-duration',
                checked: effective.reportOnlineDuration !== false,
                disabled: !state.writable,
                onChange: (event) => void toggle('reportOnlineDuration', event.target.checked),
              }),
              h(
                'label',
                { htmlFor: 'dsh-client-info-duration', style: { fontSize: 13, fontWeight: 600 } },
                '上报真实在线时长（关闭后固定上报 0）',
                overriddenBadge('reportOnlineDuration'),
              ),
            ),
            // 会话生命周期跟随：host（默认，兼容无 GUI/headless）/ window（关闭页面即下线）
            h(
              'div',
              { style: rowStyle },
              h('label', { style: labelStyle }, '会话生命周期跟随', overriddenBadge('sessionScope')),
              h(
                'select',
                {
                  style: { ...inputStyle, maxWidth: 360 },
                  disabled: !state.writable,
                  value: effective.sessionScope ?? 'host',
                  onChange: (event) => void toggle('sessionScope', event.target.value),
                },
                h('option', { value: 'host', style: optionStyle }, '宿主进程（DSH 进程活着即在线，退出时上报下线）'),
                h('option', { value: 'window', style: optionStyle }, '浏览器窗口（关闭页面即上报下线，重新打开再上线）'),
              ),
              h(
                'p',
                { style: hintStyle },
                '默认跟随宿主进程，兼容无 GUI 的命令行 / headless 部署。选择「浏览器窗口」后，',
                '关闭 DSH 页面标签页会立即收心跳并上报下线；刷新页面有宽限期保护，不会误判。',
              ),
            ),
            // 数值字段
            ...NUMBER_FIELDS.map((field) =>
              h(
                'div',
                { key: field.key, style: rowStyle },
                h('label', { style: labelStyle }, field.label, overriddenBadge(field.key)),
                h('input', {
                  type: 'number',
                  style: inputStyle,
                  disabled: !state.writable,
                  min: field.min,
                  max: field.max,
                  value: readDraft(field.key),
                  onChange: (event) => setDraft(field.key, event.target.value),
                }),
                field.hint === undefined ? undefined : h('p', { style: hintStyle }, field.hint),
              ),
            ),
            renderActionRow(false),
          ),
        // Tab 3：事件通知（独立分区：notify 在 settings 里是单个嵌套字段，
        // 无法与上面的扁平字段共用一次批量保存）
        tab === 'notify' &&
          h(
            'div',
            { style: { marginTop: 16 } },
            h(NotifyPanel, {
              // revision 变化时重挂载，确保草稿不会停留在已过期的配置上
              key: state.revision,
              value: state.value,
              revision: state.revision,
              writable: state.writable,
              onNotice: setNotice,
              onSaved: reload,
            }),
          ),
        notice === undefined
          ? undefined
          : h(
              'p',
              {
                style: {
                  marginTop: 12,
                  marginBottom: 0,
                  fontSize: 13,
                  lineHeight: 1.6,
                  color:
                    notice.kind === 'error'
                      ? 'var(--dsh-color-danger, #d64545)'
                      : notice.kind === 'success'
                        ? 'var(--dsh-color-success, #2e8b57)'
                        : 'inherit',
                },
              },
              notice.text,
            ),
        h(
          'p',
          { style: { ...hintStyle, marginTop: 16 } },
          '「测试连接」使用已保存的配置，由宿主进程直接请求服务端，凭据不会离开本机。',
          '「已覆盖」表示该字段来自你的个人配置而非部署默认值；清空文本框并保存即可恢复默认。',
        ),
      )
    }

    /**
     * 维持一条到宿主的 SSE 长连接，用「连接存活」告诉宿主「这个 DSH 页面窗口开着」。
     *
     * 这是「关闭页面就上报下线」的触发器：用户关掉浏览器标签页 / 退出 GUI 时，
     * EventSource 被浏览器销毁，宿主侧响应流的 close 由 TCP 层触发，
     * presence 据此判定离线 → 驱动会话停止并上报 CLOSE。
     *
     * 崩溃、强杀进程、断网、休眠等 beforeunload 无法覆盖的场景，SSE 的 TCP close
     * 同样能捕获——这正是选 SSE 而非主动上报的原因。
     *
     * EventSource 自带断线重连（宿主首帧已下发 `retry: 3000`），刷新页面在宿主侧
     * 表现为「断开 + 重连」，由宿主侧宽限期吸收，不会误判下线。
     *
     * 只在浏览器端建立，且 bundle 加载即运行，不依赖用户打开设置页。
     */
    let presenceSource = null
    function connectPresence() {
      if (presenceSource) return
      // 非浏览器环境（SSR / 契约测试）没有 EventSource，静默跳过
      if (typeof EventSource === 'undefined') return
      try {
        presenceSource = new EventSource(`${BRIDGE_PREFIX}/presence`)
        // EventSource 会自动按 retry 重连，这里无需手动处理；
        // 仅留空回调占位，避免某些浏览器对未处理 onerror 的告警。
        presenceSource.onerror = () => {}
      } catch {
        // 极少数环境 new EventSource 抛错（如隐私模式禁用），不影响其余功能
        presenceSource = null
      }
    }

    /** 客户端插件入口：注册一个一级设置 section */
    function apply(ctx) {
      // bundle 加载即建立 presence 长连接：GUI 打开 = 在线，关闭 = 离线
      connectPresence()
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'dsh-client-info',
            order: 260,
            label: () => '客户端上报',
          },
          ClientInfoSection,
        ),
      )
    }

    /**
     * 浏览器端 fiber 需要的服务注入。DSH 客户端 loader 挂载 bundle 时
     * 读取本导出（cordis `registry.plugin` 读 `plugin.inject`），而
     * package.json 的 `dsh.client.inject` 只负责包级依赖边，两者不是一回事。
     * 少了 `slots`，apply 里读 `ctx.slots` 会被 cordis Guard 直接拒绝
     * （cannot get property "slots" without inject）。
     */
    exports.inject = ['slots']

    exports.apply = apply
    exports.ClientInfoSection = ClientInfoSection
    exports.NotifyPanel = NotifyPanel
    // 导出事件表供契约测试与宿主侧 NOTIFY_EVENTS 做一致性校验：
    // 两边键名对不上时，界面上的勾选会静默失效（写了配置却永不触发）
    exports.NOTIFY_EVENT_FIELDS = NOTIFY_EVENT_FIELDS
    exports.BRIDGE_PREFIX = BRIDGE_PREFIX
    return module.exports
  },
})
