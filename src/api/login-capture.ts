/**
 * 应用内登录采集（Cookie 范式）的渠道配置。
 *
 * 每家三件事：**直达登录页**的 URL、抓哪些主机的 Cookie、哪些 Cookie 出现即算登录成功。
 * startUrl 全部取自 SigninHub v3.2.3 字节码里的真实登录入口常量（不是站点首页），
 * 所以点一下就落在登录表单上，不用自己找「登录」按钮。
 *
 * domains 必须写具体主机：CookieManager.getCookie(url) 只返回该 URL 适用且未过期的 Cookie，
 * 写裸域（如 xfyun.cn）读不到 agent.xfyun.cn 上的会话 Cookie。
 *
 * 两档判定：
 * - **精确档**（required 有值）：字节码里能确证的会话 Cookie 名，出现即完成；
 * - **通用档**（generic）：不知道具体 Cookie 名时，由原生按「登录态特征」判
 *   （名字像 token/session/sid/auth/ticket/bduss…且值够长），另外原生会把
 *   登录过程中跳到的子域一并纳入抓取范围，不改配置也能覆盖换域登录。
 */
import { Capacitor, registerPlugin, type Plugin } from '@capacitor/core'
import { ApiError } from './client'

export interface CaptureConfig {
  /** 官方登录入口（直达登录页）。 */
  startUrl: string
  /** 要读取 Cookie 的具体主机（含子域）。 */
  domains: string[]
  /** 这些 Cookie 名（精确匹配 name、忽略大小写，且值非空）全部命中 = 精确登录态。空则由页面特征判定。 */
  required: string[]
  /** 网页 localStorage/sessionStorage 里明确存放令牌的 key（优先于通用 token 键名匹配）。 */
  tokenKeys?: string[]
  /** 页面标题。 */
  title: string
  /** true = 不知道 Cookie 名，走登录态特征判定 + 全程域名自动纳入。 */
  generic?: boolean
}

export const CAPTURE_CONFIGS: Record<string, CaptureConfig> = {
  /* ---------- 精确档：字节码里能确证会话 Cookie 名 ---------- */
  trae: {
    title: '登录 TRAE',
    startUrl: 'https://www.trae.cn/login',
    domains: ['www.trae.cn', 'trae.cn', 'api.trae.cn'],
    required: ['Cloudide-Session'],
  },
  zcode: {
    title: '登录智谱清言',
    startUrl: 'https://chatglm.cn/main/alltoolsdetail',
    domains: ['chatglm.cn', 'www.chatglm.cn'],
    required: ['chatglm_token'],
  },
  codearts: {
    title: '登录华为云 CodeArts',
    startUrl:
      'https://auth.huaweicloud.com/authui/login?service=https%3A%2F%2Fdevcloud.cn-north-4.huaweicloud.com%2Fchat%2Fhome',
    domains: ['auth.huaweicloud.com', 'devcloud.cn-north-4.huaweicloud.com', 'codearts.huaweicloud.com'],
    required: ['SESSION_ID'],
  },
  loomy: {
    title: '登录讯飞 Loomy',
    startUrl: 'https://loomy.xunfei.cn/login',
    domains: ['loomy.xunfei.cn'],
    required: ['loomy_session'],
  },
  astudio: {
    title: '登录讯飞 AStudio',
    startUrl: 'https://agent.xfyun.cn/overview/',
    domains: ['agent.xfyun.cn', 'sso.xfyun.cn'],
    required: ['ssoSessionId'],
  },
  raccoon: {
    title: '登录小浣熊',
    startUrl: 'https://xiaohuanxiong.com/work/home?lang=zh',
    domains: ['xiaohuanxiong.com', 'www.xiaohuanxiong.com'],
    required: ['raccoon_token'],
  },
  doubao: {
    title: '登录豆包',
    startUrl: 'https://www.doubao.com/chat/',
    domains: ['www.doubao.com', 'doubao.com'],
    required: ['sessionid'],
  },

  /* ---------- 通用档：入口地址确证，会话 Cookie 名未知 ---------- */
  minimax: {
    title: '登录 MiniMax',
    startUrl: 'https://agent.minimax.cn/',
    domains: ['agent.minimax.cn', 'account.minimax.cn', 'www.minimax.io'],
    required: [],
    tokenKeys: ['_token', 'token', 'access_token'],
    generic: true,
  },
  minimaxintl: {
    title: '登录 MiniMax 国际版',
    startUrl: 'https://agent.minimaxi.com/',
    domains: ['agent.minimaxi.com', 'account.minimaxi.com', 'www.minimax.io'],
    required: [],
    tokenKeys: ['_token', 'token', 'access_token'],
    generic: true,
  },
  buddy: {
    title: '登录 CodeBuddy',
    startUrl: 'https://www.codebuddy.cn/',
    domains: ['www.codebuddy.cn', 'copilot.tencent.com'],
    required: [],
    generic: true,
  },
  workbuddy: {
    title: '登录 WorkBuddy',
    startUrl: 'https://www.workbuddy.ai/',
    domains: ['www.workbuddy.ai', 'www.workbuddy.cn', 'work.trae.ai'],
    required: [],
    generic: true,
  },
  qoder: {
    title: '登录 Qoder',
    startUrl: 'https://qoder.com/users/sign-in',
    domains: ['qoder.com', 'www.qoder.com', 'openapi.qoder.sh'],
    required: [],
    generic: true,
  },
  qodercn: {
    title: '登录 Qoder 中国版',
    startUrl: 'https://qoder.cn/',
    domains: ['qoder.cn', 'www.qoder.cn', 'openapi.qoder.com.cn'],
    required: [],
    generic: true,
  },
  gemini: {
    title: '登录 Gemini',
    startUrl: 'https://gemini.google.com/app',
    domains: ['gemini.google.com', 'accounts.google.com', 'google.com'],
    required: [],
    generic: true,
  },
  accio: {
    title: '登录 Accio',
    startUrl: 'https://www.accio.com/',
    domains: ['www.accio.com', 'accio.com'],
    required: [],
    generic: true,
  },

  /* ---------- 剩余渠道：官网/登录入口 + 通用判定（登录过程自动纳入子域） ---------- */
  lobsterai: {
    title: '登录 LobsterAI（有道）',
    startUrl: 'https://lobsterai.youdao.com/',
    domains: ['lobsterai.youdao.com', 'youdao.com'],
    required: [],
    generic: true,
  },
  cline: {
    title: '登录 Cline',
    startUrl: 'https://app.cline.bot/',
    domains: ['app.cline.bot', 'cline.bot', 'api.cline.bot'],
    required: [],
    generic: true,
  },
  officeace: {
    title: '登录 OfficeAce',
    startUrl: 'https://officeace.huaweicloud.com/',
    domains: ['officeace.huaweicloud.com', 'huaweicloud.com', 'auth.huaweicloud.com'],
    required: [],
    generic: true,
  },
  agnescode: {
    title: '登录 AgnesCode',
    startUrl: 'https://agnes-ai.com/',
    domains: ['agnes-ai.com', 'www.agnes-ai.com', 'platform.agnes-ai.com', 'agnescode.agnes-ai.cn'],
    required: [],
    generic: true,
  },
  agnescodeintl: {
    title: '登录 AgnesCode（国际版）',
    startUrl: 'https://agnes-ai.com/',
    domains: ['agnes-ai.com', 'www.agnes-ai.com', 'platform.agnes-ai.com'],
    required: [],
    generic: true,
  },
  qurwork: {
    title: '登录 QuWork',
    startUrl: 'https://quwork.cn/',
    domains: ['quwork.cn', 'www.quwork.cn', 'quwork.com'],
    required: [],
    generic: true,
  },
  deveco: {
    title: '登录 DevEco Code（华为）',
    startUrl: 'https://developer.huawei.com/consumer/cn/deveco-studio/',
    domains: ['developer.huawei.com', 'id1.cloud.huawei.com', 'oauth-login.cloud.huawei.com'],
    required: [],
    generic: true,
  },
  marvis: {
    title: '登录腾讯 Marvis',
    startUrl: 'https://marvis.qq.com/',
    domains: ['marvis.qq.com', 'qq.com', 'xui.ptlogin2.qq.com', 'open.weixin.qq.com'],
    required: [],
    generic: true,
  },
  magicrew: {
    title: '登录超级麦吉',
    startUrl: 'https://www.letsmagic.cn/',
    domains: ['www.letsmagic.cn', 'letsmagic.cn'],
    required: [],
    generic: true,
  },
  magicrewintl: {
    title: '登录 MagiCrew（国际版）',
    startUrl: 'https://www.letsmagic.ai/',
    domains: ['www.letsmagic.ai', 'letsmagic.ai', 'www.letsmagic.cn'],
    required: [],
    generic: true,
  },
  autoclaw: {
    title: '登录 AutoClaw（智谱）',
    startUrl: 'https://autoclaw.zhipuai.cn/',
    domains: ['autoclaw.zhipuai.cn', 'zhipuai.cn', 'open.bigmodel.cn', 'chatglm.cn'],
    required: [],
    generic: true,
  },
  autoclawintl: {
    title: '登录 AutoClaw（国际版）',
    startUrl: 'https://autoclaw.z.ai/',
    domains: ['autoclaw.z.ai', 'z.ai', 'chat.z.ai'],
    required: [],
    generic: true,
  },
  today: {
    title: '登录 Today',
    startUrl: 'https://www.today.cn/',
    domains: ['today.cn', 'www.today.cn'],
    required: [],
    generic: true,
  },
  todayintl: {
    title: '登录 Today（国际版）',
    startUrl: 'https://today.com.cn/',
    domains: ['today.com.cn', 'www.today.com.cn'],
    required: [],
    generic: true,
  },
  modelscope: {
    title: '登录 ModelScope（魔搭）',
    startUrl: 'https://modelscope.cn/login',
    domains: ['modelscope.cn', 'www.modelscope.cn'],
    required: [],
    generic: true,
  },
  qiniu: {
    title: '登录七牛云',
    startUrl: 'https://portal.qiniu.com/',
    domains: ['portal.qiniu.com', 'qiniu.com', 'sso.qiniu.com'],
    required: [],
    generic: true,
  },
  baizhi: {
    title: '登录百智云',
    startUrl: 'https://www.baizhi.cloud/',
    domains: ['www.baizhi.cloud', 'baizhi.cloud'],
    required: [],
    generic: true,
  },
  opencode: {
    title: '登录 OpenCode',
    startUrl: 'https://opencode.ai/',
    domains: ['opencode.ai', 'www.opencode.ai'],
    required: [],
    generic: true,
  },
  monkeycode: {
    title: '登录 MonkeyCode',
    startUrl: 'https://monkeycode.ai/',
    domains: ['monkeycode.ai', 'www.monkeycode.ai'],
    required: [],
    generic: true,
  },
  monkeycodeintl: {
    title: '登录 MonkeyCode 国际站',
    startUrl: 'https://monkeycode.ai/',
    domains: ['monkeycode.ai', 'www.monkeycode.ai', 'monkeycode.tencent.com'],
    required: [],
    generic: true,
  },
}

export function captureConfig(provider: string): CaptureConfig | null {
  return CAPTURE_CONFIGS[provider] ?? null
}

/**
 * 没有预设的渠道：给个「从官网进」的兜底入口。
 * 只放**确证过的**域名（字节码里出现过），拿不准就返回 null，让用户自己粘网址。
 */
const PROVIDER_SITE: Record<string, string> = {
  modelscope: 'https://modelscope.cn/',
  qiniu: 'https://portal.qiniu.com/',
  opencode: 'https://opencode.ai/',
  cline: 'https://app.cline.bot/',
  lobsterai: 'https://lobsterai.youdao.com/',
  marvis: 'https://marvis.qq.com/',
}

export function providerSite(provider: string): string | null {
  return PROVIDER_SITE[provider] ?? null
}

interface LoginCapturePlugin extends Plugin {
  open(options: {
    provider: string
    title: string
    startUrl: string
    domains: string[]
    required: string[]
    generic: boolean
    /** localStorage 里明确存令牌的 key（如 MiniMax 的 _token）。 */
    tokenKeys?: string[]
    /** true = 开页前静默清掉本次作用域内的 Cookie（换账号用）。 */
    clearBefore?: boolean
  }): Promise<{
    ok: boolean
    canceled?: boolean
    cookie?: string
    url?: string
    verified?: boolean
    /** 用的是进页面之前就存在的旧登录态（可能不是本次要登的号）。 */
    reused?: boolean
    /** Cookie 相对开页快照发生过变化 = 这次确实登录过。 */
    fresh?: boolean
    /** 实际会保存的域名（只在当前服务声明的同站范围内）。 */
    domains?: string[]
    /** 页面 localStorage/sessionStorage 里抓到的令牌，形如 `key\u0001value`。 */
    token?: string
    /** 读到了 Cookie 但没命中预设会话名（按页面登录态判定）——需要用户自己确认。 */
    weak?: boolean
    manualConfirmed?: boolean
  }>
}

const Native = Capacitor.isNativePlatform()
  ? registerPlugin<LoginCapturePlugin>('LoginCapture')
  : null

export interface CaptureResult {
  /** 读到了 Cookie（不代表已经登录）。 */
  ok: boolean
  canceled?: boolean
  cookie: string
  /** 最终停留的页面（兜底展示/排查用）。 */
  url?: string
  /** 真的读到了登录态（必需 Cookie 命中，或通用档认出会话 Cookie）。 */
  verified: boolean
  /** 沿用开页前旧会话（没真正重新登录），入池前必须让用户确认。 */
  reused: boolean
  /** 相对开页快照 Cookie 有变化。 */
  fresh: boolean
  /** 会保存的域名。 */
  domains: string[]
  /** 页面里抓到的令牌 `key\u0001value`（有就顺手一起存，余额接口常要它）。 */
  token: string
  /** 弱判定：读到了凭据但没命中精确会话名或明确登录后特征（手动确认保存的会带此标记）。 */
  weak: boolean
  /** 用户在原生确认框里手动点了「仍然保存」：前端不得再写成「按页面特征自动判定为已登录」。 */
  manualConfirmed: boolean
}

function ensureNative(): void {
  if (!Native) {
    throw new ApiError('应用内登录只在 Android 版可用（网页预览没法读 Cookie）', 'not-native')
  }
}

async function run(options: {
  provider: string
  title: string
  startUrl: string
  domains: string[]
  required: string[]
  generic: boolean
  tokenKeys?: string[]
  clearBefore?: boolean
}): Promise<CaptureResult> {
  ensureNative()
  const r = await Native!.open(options)
  const tk = typeof r?.token === 'string' ? r.token : ''
  return {
    ok: !!r?.ok && (!!r?.cookie || !!tk),
    canceled: r?.canceled,
    cookie: r?.cookie ?? '',
    url: r?.url,
    verified: !!r?.verified,
    reused: !!r?.reused,
    fresh: r?.fresh !== false,
    domains: Array.isArray(r?.domains) ? r!.domains! : [],
    token: tk,
    weak: !!r?.weak,
    manualConfirmed: !!r?.manualConfirmed,
  }
}

/** 打开应用内登录页（直达登录表单），登完自动抓 Cookie 返回。 */
export async function captureLogin(provider: string, clearBefore = false): Promise<CaptureResult> {
  const cfg = captureConfig(provider)
  if (!cfg) throw new ApiError('这家还没有预设的登录入口', 'no-capture-config')
  return run({
    provider,
    title: cfg.title,
    startUrl: cfg.startUrl,
    domains: cfg.domains,
    required: cfg.required,
    // 一律按通用档跑：声明同站域名优先，同时把登录过程中经过的同站子域纳入
    // （讯飞/华为/腾讯这类 SSO 会把会话落在 sso.* 上，只读声明域名会读空；跨站域名原生已过滤防混 Cookie）
    generic: true,
    tokenKeys: cfg.tokenKeys ?? [],
    clearBefore,
  })
}

/**
 * 任意网址抓取：给没有预设的渠道用（也用于用户自己想接的任何站点）。
 * 只做通用判定，登录完成后自动保存。
 */
export async function captureFromUrl(
  url: string,
  provider = 'custom',
  clearBefore = false,
): Promise<CaptureResult> {
  const u = (url ?? '').trim()
  if (!/^https:\/\//i.test(u)) throw new ApiError('自定义网址请用 https:// 开头（http:// 明文传 Cookie 不安全，已不支持）', 'bad-url')
  let host = ''
  try {
    host = new URL(u).hostname
  } catch {
    throw new ApiError('网址格式不对', 'bad-url')
  }
  return run({
    provider,
    title: `登录 ${host}`,
    startUrl: u,
    domains: host ? [host] : [],
    required: [],
    generic: true,
    tokenKeys: [],
    clearBefore,
  })
}

/** 这家的「应用内登录」该打开哪儿：预设 → 官网兜底 → null（只能粘网址）。 */
export function inAppEntry(provider: string): { url: string; exact: boolean } | null {
  const cfg = captureConfig(provider)
  if (cfg) return { url: cfg.startUrl, exact: true }
  const site = providerSite(provider)
  if (site) return { url: site, exact: false }
  return null
}

/**
 * 落库用的凭据串：默认还是原始 Cookie 串；如果页面里还抓到了令牌，就装成
 * `{"cookie":"…","access_token":"…"}` —— `credFor()` 会同时解析出 cookie 和 token，
 * 余额接口（Loomy 这类要 `token:` 头的）才有东西可用。
 */
export function captureSecret(r: CaptureResult): string {
  const cookie = (r.cookie ?? '').trim()
  const raw = (r.token ?? '').trim()
  if (!raw) return cookie
  const [rawKey, value] = raw.split('\u0001')
  const key = (rawKey ?? '').trim()
  if (!value || !isPlausibleSecretToken(value)) return cookie
  if (!/^(access[_-]?token|_token|id[_-]?token|token|jwt|auth[_-]?token)$/i.test(key)) return cookie
  const field = /^(access[_-]?token|id[_-]?token)$/i.test(key) ? 'access_token' : 'token'
  const obj: Record<string, string> = { cookie, [field]: value, token_key: key }
  if (/^_token$/i.test(key)) obj._token = value
  return JSON.stringify(obj)
}

function isPlausibleSecretToken(v: string): boolean {
  const s = v.trim()
  if (s.length < 16 || s.length > 4096) return false
  if (/^\d+$/.test(s) || /^https?:/i.test(s)) return false
  return !s.startsWith('{') && !s.startsWith('[')
}
