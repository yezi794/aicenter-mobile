/**
 * 「这家到底怎么登录」—— 35 家的登录载体矩阵 + 链接判定。
 *
 * ## 为什么要有这张表
 *
 * 上游 `dsh-providers-hub` 的新增账号入口分成好几套机制，而且**机制不同，
 * 手机上能做的事就不同**：回环回调类授权完浏览器会停在 `127.0.0.1`（手机打不开，
 * 但地址栏那条是合法回调，粘回去就行）；设备码类只要打开一条链接，电脑端自己
 * 换成 token；本地页类（扫码页/登录页跑在宿主 127.0.0.1）手机根本打不开，
 * 只能看电脑屏幕。不区分就会给出「在浏览器完成授权即可」这种对一半渠道是错的提示。
 *
 * 判定以**运行时返回的 loginUrl** 为准（见 `classifyLoginUrl`），本表只提供
 * 事前说明与手动兜底口径 —— 上游若改了某家的载体，表可能过期，但运行时判定不会。
 *
 * 依据：`src/jet-hub-rpc.ts` 的 `account.create` 逐分支 + 各 `*-oauth.ts` 的
 * 回调路径（见 DEVLOG「界面增补 v1.3」那节引用的源码行）。
 */

/** 六类载体（+ 三类不需要浏览器的）。 */
export type LoginClass =
  /** 授权完跳 `127.0.0.1:<端口>/…`，浏览器报「拒绝连接」——地址栏那条要粘回来。 */
  | 'loopback'
  /** OAuth 设备码：打开 `verification_uri_complete` 就完成，宿主自己轮询换 token。 */
  | 'device'
  /** 浏览器打开后宿主轮询 token / 读结果，没有回调、不用粘。 */
  | 'poll'
  /** 登录页本身跑在宿主 `127.0.0.1`（扫码页/短信页），手机打不开。 */
  | 'local-page'
  /** 直接读宿主那台电脑上已登录客户端的凭据，没有网页可开。 */
  | 'local-import'
  /** 粘 Cookie（豆包）。 */
  | 'cookie'
  /** 手机号 + 短信验证码。 */
  | 'sms'
  /** 粘 API Key / 凭据。 */
  | 'paste'

export interface LoginMethodInfo {
  cls: LoginClass
  /** 一句话：这家登录会发生什么。 */
  how: string
  /** 手机上该怎么做（没有就省略）。 */
  phone?: string
  /** 必须开着电脑？ */
  needPc?: boolean
}

export const CLASS_LABEL: Record<LoginClass, string> = {
  loopback: '浏览器授权 · 回调要粘回来',
  device: '设备码 · 打开链接即可',
  poll: '浏览器授权 · 电脑自动收口',
  'local-page': '登录页在电脑本机',
  'local-import': '读电脑上已登录的客户端',
  cookie: '粘 Cookie',
  sms: '短信验证码',
  paste: '粘凭据',
}

/** 短标签（筛选条与列表里的角标用，避免三类都叫「浏览器授权」）。 */
export const CLASS_SHORT: Record<LoginClass, string> = {
  loopback: '授权+粘回调',
  device: '设备码',
  poll: '电脑收口',
  'local-page': '登录页在电脑',
  'local-import': '读客户端',
  cookie: '粘 Cookie',
  sms: '短信验证码',
  paste: '粘凭据',
}

/** 手机端能做什么（矩阵页与添加页共用一段口径，避免两处说法不一致）。 */
export const CLASS_PHONE: Record<LoginClass, string> = {
  loopback:
    '手机浏览器能打开授权页。授权完会停在「无法访问 127.0.0.1」，把地址栏整条复制，回到 App 粘进「提交回调链接」——换 token 在 Hub 那边做。',
  device: '手机直接打开授权链接、确认一次就行，不用粘任何东西；Hub 自己轮询换 token。',
  poll: '手机打开授权页登完即可，Hub 自己轮询收口。',
  'local-page': '登录页/扫码页只在 Hub 那台电脑上（127.0.0.1），手机上打不开。去电脑上完成；扫码页就用手机微信扫电脑屏幕。',
  'local-import': '凭据在电脑上已登录的客户端里，只能由 Hub 读。手机上点一下发起，然后等结果。',
  cookie: '手机浏览器登官网，复制 Cookie 头，粘回 App。',
  sms: '手机收验证码，直接在 App 里提交。',
  paste: '手机直接粘贴凭据，还能顺手存进本机保险箱（不连 Hub 也能存）。',
}

/**
 * 35 家的静态口径。`cls` 与上游 `account.create` 的分支一一对应；
 * 拿不准的一律按运行时判定，不在这里编。
 */
export const LOGIN_METHODS: Record<string, LoginMethodInfo> = {
  /* ---- 回环回调：授权完停在 127.0.0.1，要粘回来 ---- */
  codearts: {
    cls: 'loopback',
    how: '华为云 OAuth，回调落在宿主 127.0.0.1:端口/oauth/callback。',
    phone: '手机授权后把地址栏整条粘回来，Hub 用 code 换 token。',
    needPc: true,
  },
  trae: {
    cls: 'loopback',
    how: 'TRAE 授权页用 auth_callback_url 跳回宿主 127.0.0.1。',
    phone: '同上：手机授权 → 复制那条 127.0.0.1 的地址 → 粘回 App。',
    needPc: true,
  },
  zcode: {
    cls: 'loopback',
    how: '智谱 OAuth，本地监听 127.0.0.1；要选国内（bigmodel）或国际（zai）站。',
    phone: '手机授权后粘回回调地址。选错站会「登录页打不开」。',
    needPc: true,
  },
  gemini: {
    cls: 'loopback',
    how: 'Google OAuth，回调落在 localhost:端口/oauth-callback；登录必须过墙。',
    phone: '手机端要能连 Google；授权后粘回 localhost 那条地址。',
    needPc: true,
  },
  accio: {
    cls: 'loopback',
    how: '阿里 Accio OAuth，回调 /auth/callback；国内/国际是两套站点。',
    phone: '手机授权后粘回回调地址。',
    needPc: true,
  },
  lobsterai: {
    cls: 'loopback',
    how: '有道 LobsterAI OAuth，回调 /auth/callback。',
    phone: '手机授权后粘回回调地址。',
    needPc: true,
  },
  autoclawintl: {
    cls: 'loopback',
    how: '智谱国际版 OAuth，回调 /auth/callback-zai。',
    phone: '手机授权后粘回回调地址。',
    needPc: true,
  },

  /* ---- 设备码：打开链接就完事 ---- */
  qoder: {
    cls: 'device',
    how: 'Qoder 设备码 + PKCE，宿主拿到 verification_uri_complete 后自己轮询。',
    phone: '打开链接确认一次即可；国际站要走代理。',
    needPc: true,
  },
  qodercn: {
    cls: 'device',
    how: 'Qoder 中国版设备码（openapi.qoder.com.cn）。',
    phone: '打开链接确认一次即可。',
    needPc: true,
  },
  minimax: {
    cls: 'device',
    how: 'MiniMax 设备码 + PKCE；会先开一次登出页清掉网页版会话。',
    phone: '先按提示登出，再打开授权链接确认。',
    needPc: true,
  },
  minimaxintl: {
    cls: 'device',
    how: 'MiniMax 国际版设备码（同样先登出旧会话）。',
    phone: '国内网络要挂代理才连得上。',
    needPc: true,
  },
  cline: {
    cls: 'device',
    how: 'Cline 设备码授权。',
    phone: '打开链接确认一次即可。',
    needPc: true,
  },
  codely: {
    cls: 'device',
    how: 'Codely 设备码（authorization.verificationUriComplete）。',
    phone: '打开链接确认一次即可。',
    needPc: true,
  },

  /* ---- 浏览器授权 + 宿主轮询（无回调） ---- */
  buddy: {
    cls: 'poll',
    how: '腾讯 CodeBuddy 的 external-link-v2：先取 state → 开浏览器 → 轮询 token。',
    phone: '手机打开链接登完即可，电脑那边自动收口。',
    needPc: true,
  },
  workbuddy: {
    cls: 'poll',
    how: 'WorkBuddy 国际版，与 CodeBuddy 同型（换 baseURL）。',
    phone: '手机打开链接登完即可。',
    needPc: true,
  },
  officeace: {
    cls: 'poll',
    how: '华为云 OfficeAce：云侧登记 state + PKCE + DPoP，授权完云侧给 code。',
    phone: '手机打开授权页确认，Hub 轮询取 code 换 token。',
    needPc: true,
  },
  agnescode: {
    cls: 'poll',
    how: 'AgnesCode 由 Hub 直接换 token，不返回授权链接。',
    phone: '点一下发起，等结果就行。',
    needPc: true,
  },
  agnescodeintl: {
    cls: 'poll',
    how: 'AgnesCode 国际版，同型。',
    phone: '点一下发起，等结果就行。',
    needPc: true,
  },
  qurwork: {
    cls: 'poll',
    how: 'QuWork：Host 开独立窗口用手机号/微信登录，登录后读模型令牌（1–2 分钟）。',
    phone: '窗口在电脑上；手机点发起后等结果。',
    needPc: true,
  },
  deveco: {
    cls: 'poll',
    how: 'DevEco Code：宿主拉华为账号登录窗（可用无痕）。',
    phone: '窗口在电脑上；手机点发起后等结果。',
    needPc: true,
  },
  marvis: {
    cls: 'poll',
    how: '腾讯 Marvis：QQ 或微信两条 OAuth 之一，必须先选；也能从 magpie 凭据导入。',
    phone: '先选 QQ/微信，再打开链接授权。',
    needPc: true,
  },
  magicrew: {
    cls: 'poll',
    how: '超级麦吉：没有 OAuth，走「读本机浏览器登录态」或「开干净窗口自己登」。',
    phone: '开窗那条可以在手机上登；读本机那条只能电脑。',
    needPc: true,
  },
  magicrewintl: {
    cls: 'poll',
    how: 'MagiCrew 国际版，与国内版同型但站点不同（账号不互通）。',
    phone: '同上。',
    needPc: true,
  },
  baizhi: {
    cls: 'poll',
    how: '百智云：网页登录一次拿 sk- + 积分会话；也支持直接粘 key。',
    phone: '手机登官网拿 key，粘回 App 更省事。',
    needPc: true,
  },
  monkeycode: {
    cls: 'poll',
    how: 'MonkeyCode：浏览器登录后换网关 Key；也支持粘 key。',
    phone: '手机登完粘 key 更稳。',
    needPc: true,
  },
  monkeycodeintl: {
    cls: 'poll',
    how: 'MonkeyCode 国际站，同型。',
    phone: '手机登完粘 key 更稳。',
    needPc: true,
  },

  /* ---- 本地页：扫码页/登录页跑在宿主 127.0.0.1 ---- */
  loomy: {
    cls: 'local-page',
    how: '讯飞 Loomy：微信扫码页由宿主本地渲染（127.0.0.1:端口）。',
    phone: '用手机微信扫电脑屏幕上的二维码；或走短信登录。',
    needPc: true,
  },
  raccoon: {
    cls: 'local-page',
    how: '商汤 Raccoon：本地页承载微信扫码 / 短信双路径。',
    phone: '用手机微信扫电脑屏幕上的二维码。',
    needPc: true,
  },
  astudio: {
    cls: 'local-page',
    how: '讯飞 AStudio：web 走本地微信扫码页，local 走读本机凭据。',
    phone: '选 web 时要扫电脑屏幕；选 local 只能在电脑上。',
    needPc: true,
  },

  /* ---- 读本机客户端 ---- */
  autoclaw: {
    cls: 'local-import',
    how: 'AutoClaw：一键导入读本机客户端凭据，或手机验证码登录。',
    phone: '想用「一键导入」必须电脑上有登录好的客户端；短信那条手机能做。',
    needPc: true,
  },

  /* ---- 不需要浏览器 ---- */
  doubao: {
    cls: 'cookie',
    how: '豆包只支持粘 Cookie（扫码那条已被上游删除：passport 要账号 SDK 现场算 sign/qs/a_bogus）。',
    phone: '手机浏览器登 doubao.com，复制整条 Cookie 粘回来。',
  },
  today: { cls: 'paste', how: '粘登录 Cookie。', phone: '手机复制 Cookie 即可，不连 Hub 也能先存本机。' },
  todayintl: { cls: 'paste', how: '粘登录 Cookie（国际站）。', phone: '同上。' },
  modelscope: { cls: 'paste', how: '粘 ms- 开头的 API Key。', phone: '手机就能存。' },
  qiniu: { cls: 'paste', how: '粘七牛云 API Key。', phone: '手机就能存。' },
  opencode: { cls: 'paste', how: '粘 Key，或建一个匿名通道（免 Key）。', phone: '手机就能存。' },
}

export function loginMethodOf(provider: string): LoginMethodInfo | undefined {
  return LOGIN_METHODS[provider]
}

/** 运行时判定：这条 `loginUrl` 该让手机上做什么。 */
export type LoginShape =
  /** 没给链接：窗口由宿主自己开（或这家根本不用浏览器）。 */
  | 'none'
  /** 指向宿主 127.0.0.1 的页面：手机打不开。 */
  | 'local'
  /** 外网授权页，回调落回环 —— 授权完要粘地址。 */
  | 'loopback'
  /** 外网授权页，宿主自己收口。 */
  | 'link'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const LOOPBACK_PARAMS = ['redirect_uri', 'auth_callback_url', 'callback_url', 'redirect', 'return_url']

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase())
}

/**
 * 判定一条登录链接。
 *
 * ⚠️ 不能只看链接自身 host：回环类给的是**外网授权页**，回环地址藏在
 * `redirect_uri` / `auth_callback_url` 里（TRAE 的参数名就是后者，不是标准名）。
 */
export function classifyLoginUrl(loginUrl: string): LoginShape {
  const raw = (loginUrl ?? '').trim()
  if (!raw) return 'none'
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return 'none'
  }
  if (isLoopbackHost(u.hostname)) return 'local'
  for (const key of LOOPBACK_PARAMS) {
    const v = u.searchParams.get(key)
    if (!v) continue
    try {
      const target = new URL(v)
      if (isLoopbackHost(target.hostname)) return 'loopback'
    } catch {
      // 有的回调地址不是绝对 URL（`/oauth/callback`），退回前缀判断
      if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(v)) return 'loopback'
    }
  }
  return 'link'
}
