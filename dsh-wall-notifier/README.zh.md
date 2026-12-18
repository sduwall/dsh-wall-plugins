# @sduwall/dsh-wall-notifier

[English](README.md) · 简体中文

DSH 插件：把内网的**邮件**与**消息发送**接口包装成一种能力，同时以两种形态暴露：

- **Cordis 服务** `ctx.dshWallNotifier` —— 供其他插件调用；
- **工具** `notify_email` / `notify_message` —— 供大模型调用。

## DSH 版本兼容

本插件自 0.2.2 起跟随仓内统一基线：**DSH `>=0.2.2-rc.5 <0.3.0`**，配套
`cordis ^4.1.0`、`cordis-plugin-loader ^1.1.0`、`dsh-settings` / `dsh-tools` / `dsh-host-webserver`
`>=0.2.2-rc.5 <0.3.0`。

- `0.2.2-rc.5` 是**统一初始基线**：该版本锁定 cordis `~4.1.0`、loader `~1.1.0`、
  各 `@deepseek-ai/dsh-*` 精确 `0.2.2-rc.5`、schemastery `~3.19.0`。
- 基线之上（如 `0.2.3-alpha.*`）也能跑，但须先真机验证再登记，不要手写「已验证」。
- **旧世代不再承诺**：0.1.x 那套 `installSettingsSection` 接口（`0.1.2-alpha.2`~`0.1.6-alpha.1`）
  已退出 peer 范围，源码里对旧世代的探测兜底保留，但不再列为受支持版本。
- **校验方式**：`node scripts/verify-dsh-env.mjs`（仓根 `scripts/`）把声明范围内每个已发布版本
  真实装进缓存再 import + 契约探测；退出码 `0` 才算通过。

如需在旧版 DSH 上运行，请锁定 `@sduwall/dsh-wall-notifier@0.1.0`。

## 为什么不用现成的 MCP server

社区已有 `aahl/mcp-notify`（企微/钉钉/飞书/Telegram）、`Godzillas/im-notifier`、
`decloudz/mcp-nodemailer`、`u1pns/sendmail-mcp` 等实现，它们都能让**大模型**发消息。

但 MCP server 是外部进程，其工具经 `dsh-mcp-client` 注册进 `ctx.tools`，
**其他 DSH 插件拿不到**——插件之间唯一的通信方式是 Cordis 服务。所以只要需求里
有「别的插件也要用」，就必须有一个宿主内的服务层。

本插件的做法：服务层与工具层共用同一套适配层与白名单校验，两条路径不可能不一致。

> 若只需要「模型能发」，确实可以直接挂现成 MCP server（用 `dsh-wall-mcp-manager`
> 管理即可，零开发）。但内网接口是自定义协议时，改造那些项目的成本与本插件相当，
> 而它们给不了服务层。

## 快速验证（网易 163 + 飞书）

内网接口还没就绪时，可以先用这两个公网服务把插件整条链路跑通——
**改造点只在这两个通道，等内网接口好了再换 `http` 通道即可，上层不动。**

### 1. 准备凭据

**网易 163 邮箱**：网页版 → 设置 → POP3/SMTP/IMAP → 开启 SMTP → 生成
**16 位客户端授权码**。两个坑：
- `pass` 填授权码，**不是**邮箱登录密码（填错表现为 535 认证失败）；
- 发件人必须与认证账号完全一致，否则网易返回 **553** 拒收。

**飞书群机器人**：群设置 → 群机器人 → 添加自定义机器人 → 复制 Webhook 地址。
安全设置若选了「加签」，把密钥填进 `secret`；若选了「自定义关键词」，
正文必须含关键词，**否则飞书静默丢弃消息但仍然返回成功**。

### 2. 装依赖并自检

```bash
pnpm install          # 会带上可选的 nodemailer（走 SMTP 才需要）
```

```powershell
$env:NOTIFIER_MAIL_USER   = 'your_bot@163.com'
$env:NOTIFIER_MAIL_PASS   = 'ABCDEFGHIJKLMNOP'      # 16 位授权码
$env:NOTIFIER_FEISHU_URL  = 'https://open.feishu.cn/open-apis/bot/v2/hook/xxx'
# $env:NOTIFIER_FEISHU_SECRET = 'xxxx'              # 仅在选择「加签」时
# $env:NOTIFIER_SIGN_SECRET   = 'yyyy'              # 仅在使用出站内容签名时

node scripts/live-check.mjs          # 只自检，什么都不发
node scripts/live-check.mjs --send   # 真发一封邮件 + 一条群消息
```

设了 `NOTIFIER_SIGN_SECRET` 就多一节签名自检，且**实际发送也会带上签名**——
三件事都会验：签名算得出且验得过、改一个字立刻验不过、换把密钥验不过。
后两条比第一条重要：只验正例的话，一个把签名算成常量的实现也能全绿。

自检会打印实际要发的飞书报文，方便对着官方文档核对字段——
飞书 webhook 没法做试探性请求（发就是真发了），看报文是最直接的排障方式。

### 3. 装进 DSH

验证通过后，把配置写进 profile 的 `cordis.patch.yml`
（`$DSH_HOME/profiles/<profile>/cordis.patch.yml`）。完整可复制示例见
仓库 `cordis.patch.yml` 头部注释。**注意 patch 是整体替换 `config`，要写全。**

#### 推荐：密钥走环境变量（不落盘）

YAML 里敏感字段留空，运行时由同名环境变量注入。这样 `cordis.patch.yml`
可以安全提交 / 同步，密钥只在进程启动时从环境读取：

```yaml
- id: dsh-wall-notifier
  config:
    enabled: true
    mail:
      mode: smtp
      smtp:
        preset: netease-163    # 自动给出 smtp.163.com:465 (SSL)
        user: ''               # 留空即走环境变量 NOTIFIER_MAIL_USER
        pass: ''               # 留空即走环境变量 NOTIFIER_MAIL_PASS（16 位授权码）
        from: ''               # 留空即取 user，避免 553
    im:
      mode: webhook
      webhook:
        platform: feishu
        url: https://open.feishu.cn/open-apis/bot/v2/hook/xxx
        secret: ''             # 留空即走环境变量 NOTIFIER_FEISHU_SECRET
    policy:
      requireApproval: true    # 模型调用前必须人工确认（默认开）
      allowedDomains: ['163.com']
```

启动 DSH 前注入环境变量（任选其一）：

```bash
# 方式 A：.env 文件 + source（记得 chmod 600，且别进版本库）
export NOTIFIER_MAIL_USER='your_bot@163.com'
export NOTIFIER_MAIL_PASS='ABCDEFGHIJKLMNOP'     # 16 位授权码
export NOTIFIER_FEISHU_SECRET='飞书加签密钥'       # 仅飞书侧选了「加签」时
# export NOTIFIER_SIGN_SECRET='xxxx'              # 仅开启出站内容签名时

# 方式 B：系统钥匙串 / DSH 自身 secret 机制喂进同一个进程环境
```

变量优先级：**YAML 写了非空值 → 用 YAML；YAML 留空 / 不填 → 用环境变量；都无 → 判未配置**。

#### 备选：密钥直接写进 settings.yaml

若不想用环境变量，把 `pass` / `secret` 直接填进 `$DSH_HOME/settings.yaml`
（或上面的 `cordis.patch.yml`）。注意这两处都在磁盘明文，**别进版本库**。
`mail.smtp.pass`、`im.webhook.secret`、`signature.secret` 都是 `secret` 角色，
设置界面不会回显明文，但**磁盘上仍是明文**——环境变量方式更安全。

## 接入形态

配置命名空间 `dsh-wall-notifier`：

```yaml
dsh-wall-notifier:
  enabled: true
  mail:
    mode: http            # 默认通道：http | smtp。两段可以同时配置，见「通道选择」
    http:
      url: https://intranet.example.com/api/mail/send
      method: POST
      token: ''           # 凭据，role('secret')，永不出网
      timeoutMs: 15000
    smtp:                 # mode: smtp 时生效，需要 pnpm add nodemailer
      preset: custom      # netease-163 | qq | gmail | custom
      host: smtp.intranet.example.com   # 显式配置一律覆盖预设
      port: 465
      secure: true
      user: bot@example.com
      pass: ''
      from: bot@example.com
  im:
    mode: http            # 默认通道：http | webhook。同上，两段可同时配置
    http:
      url: https://intranet.example.com/api/im/send
      token: ''
    webhook:              # 群机器人；url 本身即凭据
      platform: wecom     # wecom | dingtalk | feishu
      url: ''
      secret: ''          # 钉钉加签用
  policy:
    requireApproval: true   # 模型调用前人工确认，默认开
    allowExternal: false    # 是否放行白名单外的收件人
    allowedDomains: ['example.com']
    allowedTargets: []
```

| 形态 | 适用 | 改造点 |
| --- | --- | --- |
| `http` | 内网自建发送接口（最常见） | `src/adapter.js` 的 `createHttpAdapter`，改请求体字段映射 |
| `smtp` | 标准 SMTP（Exchange / Postfix / 163 / QQ / Gmail） | 无需改造，选 `preset` 或配 host/port 即可 |
| `webhook` | 企微 / 钉钉 / 飞书群机器人 | `WEBHOOK_BUILDERS`，按平台调消息体 |

`preset` 只提供 `host` / `port` / `secure` 的默认值，**显式配置一律覆盖**，
凭据永远自己填。它还有两个附加作用：标出哪些服务商要求「发件人必须与认证账号
一致」（构造阶段就挡住，而不是等 553），以及给出去哪儿取授权码的提示。

`port` 与 `secure` 必须匹配：**465 是隐式 TLS，要 `secure: true`；587 / 25 走
STARTTLS，要 `secure: false`**。配成 465 + `secure: false` 时服务端会在 SMTP 握手前
直接断开，只能看到 `Unexpected socket close`——所以这个组合在解析阶段就会被拒绝。
不确定就把两项都留空（Web 面板里「加密方式」选 `auto`），回落预设最稳。

## 支持的发送格式

统一请求里 `format` 可取 `text`（默认）/ `markdown` / `html`。
**不同形态的支持程度不同**——这是目标平台的能力差异，不是配置问题：

| 形态 | text | markdown | html |
| --- | --- | --- | --- |
| `http` | ✅ 透传 | ✅ 透传 | ✅ 透传（取决于内网接口） |
| `smtp` | ✅ `text` 字段 | ⚠️ 按纯文本发（不渲染） | ✅ `html` + 自动补纯文本备选 |
| `webhook`·企微 | ✅ `msgtype: text` | ✅ `msgtype: markdown` | ⬇️ 降级为纯文本（剥标签） |
| `webhook`·钉钉 | ✅ `msgtype: text` | ✅ `msgtype: markdown`（自动补 title） | ⬇️ 降级为纯文本（剥标签） |
| `webhook`·飞书 | ✅ `msg_type: text` | ✅ `msg_type: interactive` 卡片 + `lark_md`（自动补 title） | ⬇️ 降级为纯文本（剥标签） |

> **飞书没有 markdown 消息类型。** 自定义机器人只接受 `text` / `post` / `image` /
> `share_chat` / `interactive` 五种，照抄钉钉的 `msg_type: 'markdown'` 会被拒。
> 要渲染 markdown 只能走 interactive 卡片、正文标签用 `lark_md`。
> 另外飞书加签的 `timestamp` 用**秒**，钉钉用**毫秒**——算法相同（都是
> `base64(HMAC-SHA256(secret, "<ts>\n<secret>"))`），单位写错表现为签名校验失败。

三条规则：

1. **降级必告知。** 平台不支持的格式会降级，但会在回执 `detail` 里写明
   「不支持 HTML，已按纯文本发送」——发送不可逆，静默换格式比直接失败更糟。
2. **未知值回落 `text`。** 模型传入别的值不会报错，按纯文本发，可读优先。
3. **SMTP 的 HTML 一定带纯文本备选。** 只有 `html` 没有 `text` 的信在部分客户端
   直接进垃圾箱，纯文本客户端则一片空白。

`subject` 缺失时，钉钉 / 飞书 markdown 的必填 `title` 会回落到正文首行（截断 64 字符）——
模型经常只给 `body` 不给 `subject`，不兜住会直接被平台拒。

想让 SMTP 也渲染 markdown，在 `createSmtpAdapter` 里接 `marked` 或 `markdown-it`
转成 HTML 即可，不必动上层。

**适配内网时只改 `src/adapter.js`。** 上层只认统一请求：

```js
{ to: string[], subject?: string, body: string, format?: 'text'|'markdown'|'html' }
```

比如内网接口要求的字段名是 `recipients` / `title` / `content`，改 `createHttpAdapter`
里那一行 `JSON.stringify(req)` 做一次映射即可。

## 通道选择

四种形态**不是四选一，而是两两一组、组内的两条可以并存**：

| 类别 | 通道 | 说明 |
| --- | --- | --- |
| 邮件 `mail` | `http` / `smtp` | `mode` 指定默认，两段配置可同时存在 |
| 消息 `im` | `http` / `webhook` | 同上 |

好处是换通道不必改配置重启——两套都配着，默认走 `mode` 那条，发送时临时换道：

```js
await ctx.dshWallNotifier.sendMail({ to: [...], subject: 'x', body: 'y' })             // 走默认通道
await ctx.dshWallNotifier.sendMail({ to: [...], body: 'y' }, { via: 'smtp' })          // 本次走 SMTP
await ctx.dshWallNotifier.sendMessage({ to: [...], body: 'y' }, { via: 'webhook' })    // 本次走群机器人
```

换道是**单次**行为，不会改写默认通道。传了不存在的通道会明确报错并列出可用通道。

三条实现约定：

1. **懒构建。** 通道只在真正被用到时才创建。配了 SMTP 但一直在走 HTTP 网关，
   就不会建立那条 SMTP 长连接；没装 `nodemailer` 也只会在真的要走 SMTP 时才报错，
   不连累另一条通道。
2. **换配置整体重建。** 改了接口地址或凭据后重建通道组，旧的会依次 `dispose()`
   （SMTP 的连接池在这里释放）。
3. **工具层不暴露 `via`。** 通道是基础设施细节，模型不该也不需要知道内网有几条路，
   它只管调 `notify_email` / `notify_message`，走管理员配好的默认通道。

查询当前通道：

```js
ctx.dshWallNotifier.channels
// → { mail: { default: 'http', available: ['http','smtp'] },
//     im:   { default: 'webhook', available: ['http','webhook'] } }
```

## 设置面板（进 dsh 原生设置，无需单独后台）

本插件的配置界面**直接出现在 dsh 的设置面板里**，不需要单独起一个后台服务。实现分两层：

1. **数据层** —— `src/index.js` 调 `installSettingsSection` 把配置 Schema 注册进 dsh 的 `settings` 服务，使配置可经 settings 读写并热更新。
2. **UI 层（关键）** —— `lib/client.js` 是一个浏览器端 bundle（经 `package.json` 的
   `dsh.client` 声明由宿主加载）。它用 `ctx.slots.inject('settings.section', ...)` 往 dsh
   设置面板注册一节「**通知 (Wall Notifier)**」，组件内通过桥 `/dsh-wall-notifier/api/*`
   读写配置、运行自检、发送测试。

宿主加载本插件后，设置里即出现该节；保存即热更新，无需重启 DSH。**这正是一个 DSH 插件的
标准用法**——参考插件 `dsh-wall-mcp-manager` 用的就是同一套机制（`lib/client.js` +
`package.json` 的 `dsh.client.inject`）。

> 预设说明：因为 DSH 官方 settings RPC 对第三方命名空间有 `WEB_SETTINGS_NAMESPACES`
> 硬编码白名单（会拒绝 `dsh-wall-notifier`），UI 层不走官方 RPC，而是走本插件自建的桥
> （`src/ui-server.js` 注册在宿主的 `webServer` 上）。因此面板能读写的前提是**宿主启用了
> `webServer`**——而 dsh 客户端设置 UI 本身就依赖 `webServer`，二者一致。

### 面板覆盖的配置项

面板顶部是「启用本插件」总开关，下面用 **Tab** 分组，每次只展示当前 Tab 的字段：

- **邮件通道**：`http`（自建网关）/ `smtp`（163/QQ/Gmail 预设 + 自定义），按模式显隐字段；可配默认发件人 `from`、默认收件人。
- **消息通道**：`http`（自建网关）/ `webhook`（群机器人）——飞书 / 企业微信 / 钉钉，可配平台、Webhook 地址、加签密钥 `secret`；可配默认收件人。
- **收件人策略**：收件人 / 域名白名单、是否放行白名单外收件人、模型调用是否需人工确认。
- **出站签名**（可选）：HMAC 密钥。
- 工具栏（Tab 之上，全局）：保存配置、运行自检、发送测试——测试按钮跟随当前 Tab 切换为「发送测试邮件 / 发送测试消息」。

### 后端桥接口（均走 `ctx.settings`，密钥不落浏览器）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET  | `/dsh-wall-notifier/api/config` | 读取当前配置（经 `redactSecrets` 脱敏） |
| PUT  | `/dsh-wall-notifier/api/config` | 合并保存（空串密钥不入合并，避免覆盖已有值） |
| POST | `/dsh-wall-notifier/api/test`   | 发一封测试信 / 消息 |
| GET  | `/dsh-wall-notifier/api/verify` | 通道自检（不发消息） |

### 真机宿主验证

宿主确已启用 `webServer`（dsh 客户端设置 UI 本身依赖它）时，启动 dsh 后直接打开
**设置 → 通知 (Wall Notifier)** 即可看到本插件配置节。端口情况可在宿主配置里查
（`dsh --profile <profile> --dump-config` 找 `webServer` 段）。通道通不通也可脱离界面
先跑 `node scripts/live-check.mjs` 验一遍真实凭据。

## 其他插件怎么用

```js
export const inject = ['dshWallNotifier']

export function apply(ctx) {
  // 可选：先自查策略，避免发出去才被拒
  const verdict = checkRecipients(['someone@example.com'], ctx.dshWallNotifier.policy)
  if (!verdict.ok) return

  await ctx.dshWallNotifier.sendMail({
    to: ['someone@example.com'],
    subject: '构建完成',
    body: '流水线 #123 已通过',
  })
}
```

服务层**不做人工确认**（那是模型调用的闸门），插件主动调用由调用方自己负责。

服务方法一律返回 promise：未启用时 `current()` 是同步抛出的，如果方法本身不是
`async`，调用方的 `.catch()` 会在挂上之前就炸掉。

## 大模型怎么用

注册两个工具，模型按工具名调用即可，无需知道内网有几条通道：

| 工具 | `to` | 说明 |
| --- | --- | --- |
| `notify_email` | **必填** | 白名单内的邮箱，多个用逗号分隔 |
| `notify_message` | webhook 通道下**可省略** | 目标由机器人绑定的群决定；`http` 通道下必填 |

调用前会经 `tools/pre-execute` 闸门弹人工确认（`requireApproval: false` 可关），
执行时才走白名单与适配器。失败一律回 `{ ok: false, detail }`，模型能读到具体原因
（授权码错、白名单拦截、平台业务错误），不会拿到一条堆栈。

## 出站内容签名（可选）

收件方凭什么相信一封信真的是本系统发的、内容没在途中被改过？开启后，发送前用
HMAC-SHA256 对**实际投递的内容**算一个签名随信发出，对端拿同一把密钥按同样规则
重算即可验证。

**它是签名，不是加密。** 内容仍然明文可读。它证明的是**来源与完整性**，
不提供任何机密性——别拿它发口令。

### 配置

```yaml
signature:
  enabled: true
  secret: ''          # HMAC 密钥；接收侧校验用同一把
  keyId: default      # 密钥标识，轮换时可并存新旧两把
  placement: both     # both | header | body
  maxAgeSec: 0        # 校验时的时效窗口（秒）；0 = 不校验时间
```

默认**关闭**。签名只有在「对端持有同一把密钥且有校验程序」时才有意义，否则只是
正文末尾一段没人看的噪声——开启前先确认接收侧准备好了。

`placement` 决定签名落在哪：

| 取值 | 行为 |
| --- | --- |
| `both`（默认） | 邮件头 / HTTP 头 + 正文末尾都写。头方便程序读，正文耐转发 |
| `header` | 只写头，正文保持干净 |
| `body` | 只写正文 |

webhook 通道**没有自定义头可用**（能发的字段都是平台定死的），那里一律落正文。

### 签的是什么

签名覆盖 `收件人 + 主题 + 正文 + 时间戳 + keyId`，用 JSON 规范化后取 HMAC。
**用 JSON 而不是换行拼接**：正文几乎必然含换行，按换行拼字段的话，
「主题结尾挪一点到正文开头」与「主题更长、正文更短」会得到同一份材料——
那是可以被利用的挪位攻击。

关键一点：**签的是实际投递出去的那份内容，不是入口收到的那个请求。** 所以签名
在适配层做，工具层和服务层都不碰：

| 通道 | 签名覆盖 |
| --- | --- |
| `smtp` | 纯文本正本（HTML 邮件的 `text` 备选由 `stripTags` 得到，两种视图验的是同一份材料）、收件人、主题 |
| `http` | 信封里的 `to` / `subject` / `body`——对端看到的与这里签的完全一致 |
| `webhook` | 平台报文里的**正文字符串**，外加独立标题字段；企微与纯文本消息没有独立标题，签空串 |

两处刻意的例外：

- **`to` 不进 webhook 签名。** 群机器人的目标由创建机器人时绑定的群决定，`to`
  根本不影响投递，签它只会让校验方多一个对不上的字段。
- **签名块本身不进签名材料。** 否则收件方永远复现不出来（鸡生蛋）——
  正文里那段 `-----BEGIN NOTIFIER SIGNATURE-----` 块是签完之后才附加的。

### 接收侧怎么验

```js
import { verifyDelivered } from './src/signature.js'

// 传入收到的正文、主题、收件人；正文里的签名块会自动剥离
const verdict = await verifyDelivered(
  { to: ['a@example.com'], subject: '构建完成', body: receivedText },
  { enabled: true, secret: '同一把密钥', keyId: 'default', maxAgeSec: 3600 },
)
// → { ok: true, reason: '签名有效' }
```

插件里也暴露了同一个能力，`enabled: false` 的只收不发部署同样可用：

```js
await ctx.dshWallNotifier.verifySignature({ to, subject, body })
```

`maxAgeSec` 设了才校验时间，用于防重放：一封签名有效的旧信被重新投递时会被拒。
时钟不同步的环境留了一点余量——签名方时钟略快于校验方时，允许 60 秒的「未来」
偏差，再多就拒（把时钟往前调是绕过时效的常见手法）。

### 密钥轮换

签名里带 `keyId`，校验方据此选密钥。轮换时两把并存：新信签 `kid=v2`，校验方
`v1` / `v2` 都认，等旧信都过期了再撤掉 `v1`。

### 局限

- **不是加密。** 明文传输，只证来源与完整性。
- **不防内部人。** 拿到 `secret` 的人能签出任意合法签名，密钥与代码是同等保护级别。
- **不防删除。** 攻击者删掉整封信比篡改它容易得多，签名对「没收到」无能为力。
- **模型不能决定签不签。** 工具层刻意不暴露签名参数——那是管理员的部署决策，
  让模型自己选，等于让它可以关掉。

## 安全设计

前三条防线管的是「别发错」，出站签名管的是「收到的能验明正身」，两者互补不重叠。
下面说的仍是发得对不对。

发送是不可逆的外部副作用，且模型的收件人判断可能来自被污染的上下文
（邮件正文、网页内容里的诱导），所以有三道防线：

1. **白名单硬校验**（`src/policy.js`）：域名白名单 + 完整地址白名单，
   默认拒绝白名单外的一切；`allowExternal: true` 才放行。
   被拒时**一个字节都不会发出去**——校验在构造请求之前。

   **唯一例外：群机器人 webhook 通道不做收件人校验。** 它的目标由创建机器人时
   绑定的群决定，模型传什么 `to` 都改不了，校验只是逼你往 `allowedTargets` 里
   塞一个占位符，没有任何安全收益。适配器用 `usesRecipients: false` 标记这一点，
   上层据此跳过校验；把 `im.mode` 换成 `http` 后校验会自动恢复。
2. **人工确认**（`tools/pre-execute` 钩子）：模型调用默认返回 `{ kind: 'ask' }`，
   由宿主弹确认。`policy.requireApproval: false` 可关——只建议在受控场景关。
3. **凭据不出网**：`token` / `pass` / `secret` 都是 `role('secret')`，
   settings 的 `redactSecrets` 会剥掉它们，界面只显示「已配置 / 未配置」。

另外：**取消会向下传播**。工具执行转发 `exec.signal`，用户中断时立刻放弃在飞的请求。

## 安装

```bash
dsh plugin --profile <profile> add @sduwall/dsh-wall-notifier
# 或本地源码目录
dsh plugin --profile <profile> add ./dsh-wall-notifier
```

出厂 `enabled: false`，安装本身不发起任何请求。部署级配置写在 profile 的
`cordis.patch.yml`（注意 patch 整体替换 `config`）。敏感字段（账号 / 授权码 /
加签密钥 / 签名密钥）留空即自动从同名环境变量读取（`NOTIFIER_MAIL_USER`、
`NOTIFIER_MAIL_PASS`、`NOTIFIER_FEISHU_SECRET`、`NOTIFIER_SIGN_SECRET`），
因此 `cordis.patch.yml` 可安全提交；密钥只在运行时注入，不落盘。
若不用环境变量，再考虑写 `$DSH_HOME/settings.yaml`（仍是磁盘明文，别进版本库）。

## 关于设置界面

配置面板**直接进 dsh 原生设置**（见上方「[设置面板](#设置面板进-dsh-原生设置无需单独后台)」一节），
宿主加载插件后设置里出现「通知 (Wall Notifier)」一节，保存即热更新。它由两层协作实现：

1. **数据层 `installSettingsSection`** —— 把配置 Schema 注册进 dsh 的 `settings` 服务，提供
   读写与热更新能力（改完立即重建适配器）。
2. **UI 层 `lib/client.js`** —— 浏览器端 bundle，经 `package.json` 的 `dsh.client` 声明由宿主
   加载，用 `ctx.slots.inject('settings.section', ...)` 把表单注册进设置面板；表单通过桥
   `/dsh-wall-notifier/api/*` 与后端通信（桥由 `src/ui-server.js` 注册在宿主 `webServer` 上）。

> 之所以需要自建桥而非官方 settings RPC：DSH 官方的 `WEB_SETTINGS_NAMESPACES` 白名单硬编码，
> 第三方插件命名空间会被拒。所以面板可用前提是**宿主启用 `webServer`**（而 dsh 客户端设置 UI
> 本身依赖 `webServer`，二者一致）。

若宿主未启用 `webServer`，原生设置面板里的本节无法读写（但配置仍可经 `settings.yaml`
或组合层 patch 修改）。

## 目录结构

```
dsh-wall-notifier/
├── package.json           # Bundle 声明（dsh.bundle.patch）
├── cordis.patch.yml       # 插件条目与默认配置（出厂 enabled: false）
├── src/
│   ├── index.js           # 插件入口：Config Schema + provide 服务 + 注册工具 + 审批钩子 + 可选 Web UI
│   ├── adapter.js         # 适配层：统一请求 → 内网接口（唯一需要改造的文件）
│   ├── signature.js       # 出站内容签名（可选）：HMAC 签名与校验
│   ├── policy.js          # 收件人白名单校验
│   ├── tools.js           # defineTool：notify_email / notify_message
│   └── ui-server.js       # 可选 Web 配置后端（桥）：/api/config|test|verify
├── lib/
│   └── client.js          # 浏览器端 bundle：注册进 dsh 设置面板的「通知」一节（dsh.client）
├── scripts/
│   └── live-check.mjs     # 真机自检：用真实凭据验证 163 / 飞书 / 签名，可 dry-run
└── tests/
    ├── adapter.test.mjs   # 适配层：各形态对三种格式的处理（打桩 fetch，不触网）
    ├── signature.test.mjs # 签名：算得出、验得过、篡改/换密钥/过期一律验不过
    ├── plugin.test.mjs    # 插件层：真实 Cordis 上下文里跑通 Schema/服务/工具/闸门
    └── ui.test.mjs        # Web 后端桥：路由 / 脱敏 / 深合并 / 测试 / 自检
```

```bash
pnpm test                  # 适配层 + 签名 + 插件层 + UI 全部通过（不触网、不需真实凭据）
pnpm run test:adapter      # 只跑适配层
pnpm run test:signature    # 只跑签名
pnpm run test:plugin       # 只跑插件层
pnpm run test:ui           # 只跑 Web 后端桥（22 断言）
pnpm run check             # 源文件与测试的语法检查
node scripts/live-check.mjs          # 真机自检，不发任何内容
node scripts/live-check.mjs --send   # 真发一封邮件 + 一条群消息
```

> `plugin.test.mjs` 的发送类用例刻意用 `http` 通道：**SMTP 走裸 socket，
> `fetch` 打桩拦不住**，用 smtp 通道跑会真的连到 `smtp.163.com`。
> SMTP 的真机验证交给 `live-check.mjs`，那才是该拿真实凭据跑的地方。

## 换成内网自己的接口

等内网的邮件 / 消息服务开发完，改两处即可，其余不动：

1. 配置里把 `mail.mode` / `im.mode` 改成 `http`，填上内网地址与 token；
2. 若内网字段名与统一请求不一致（`to` / `subject` / `body` / `format`），
   改 `createHttpAdapter` 里 `JSON.stringify(req)` 那一处做一次映射。

`smtp` 与 `webhook` 两段可以**留着不删**：它们作为备用通道，运行时用
`{ via: 'smtp' }` 之类临时换道，内网接口出问题时有退路。
