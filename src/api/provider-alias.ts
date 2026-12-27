/**
 * 「导进来的账号怎么才算真的是那个渠道的账号」—— 渠道名归一 + 凭据字段归一。
 *
 * ## 为什么需要它
 *
 * 电脑端 JetHub 的备份里，账号是**按 key 存在一张表里的**，key 长这样：
 *
 * ```
 * qodercn_account_8684a004      → {"secret":"…"}
 * loomy_account_191c514d        → {"access_token":"…"}
 * opencode_anon_5977a461        → {"apiKey":"…"}
 * QODERCN_ACCOUNT_8684A004      → {…}      ← 更老的一版是大写
 * ```
 *
 * 直接把这个 key 当渠道 id 存进保险箱，结果就是：账号确实进来了（总数 64），但
 * 每个渠道卡片都显示「0 个账号」，签到页更是整个不显示 —— 因为界面按
 * `provider === 'qodercn'` 过滤，而库里躺的是 `qodercn_account_8684a004`。
 *
 * 同理，电脑端存凭据的字段名也不统一（`secret` / `access_token` / `apiKey` /
 * `Cookie` 数组……），而本机签到适配器只认 `token` / `refreshToken` / `machineId`。
 * 光把渠道名修对，签到还是会说「缺少 token」。所以这里做两件事：
 *
 * 1. `normalizeProviderKey()`：把各种 key 收敛成 `PROVIDERS` 里的 id；
 * 2. `credFor()`：把任意凭据 JSON 摊平成适配器认得的字段（含按 `dt-`/`drt-`/
 *    `mmoat_`/`eyJ` 前缀嗅探），并保留原始字段不丢。
 */

import { PROVIDERS } from './providers'

const IDS = new Set(PROVIDERS.map((p) => p.id))

/** 别名（小写、下划线归一后查表）。左边是可能见到的写法，右边是渠道 id。 */
const ALIASES: Record<string, string> = {
  // 浏览器授权类
  codearts: 'codearts',
  huaweicodearts: 'codearts',
  hwcodearts: 'codearts',
  buddy: 'buddy',
  codebuddy: 'buddy',
  tencentbuddy: 'buddy',
  workbuddy: 'workbuddy',
  workbuddyintl: 'workbuddy',
  lobster: 'lobsterai',
  lobsterai: 'lobsterai',
  youdao: 'lobsterai',
  qoder: 'qoder',
  qoderintl: 'qoder',
  qoderio: 'qoder',
  qodercn: 'qodercn',
  qoderchina: 'qodercn',
  trae: 'trae',
  traecn: 'trae',
  traesolo: 'trae',
  cline: 'cline',
  raccoon: 'raccoon',
  sensetime: 'raccoon',
  zcode: 'zcode',
  zhipu: 'zcode',
  gemini: 'gemini',
  geminicodeassist: 'gemini',
  officeace: 'officeace',
  accio: 'accio',
  alibabaaccio: 'accio',
  astudio: 'astudio',
  iflytek: 'astudio',
  xinghuo: 'astudio',
  agnescode: 'agnescode',
  agnescodeintl: 'agnescodeintl',
  qurwork: 'qurwork',
  quwork: 'qurwork',
  deveco: 'deveco',
  marvis: 'marvis',
  magicrew: 'magicrew',
  magicrewintl: 'magicrewintl',
  supermagi: 'magicrew',
  minimax: 'minimax',
  minimaxcn: 'minimax',
  minimaxcode: 'minimax',
  minimaxintl: 'minimaxintl',
  minimaxglobal: 'minimaxintl',
  // 短信类
  loomy: 'loomy',
  loomycn: 'loomy',
  autoclaw: 'autoclaw',
  autoclawcn: 'autoclaw',
  autoclawintl: 'autoclawintl',
  // 粘贴类
  doubao: 'doubao',
  doubaocn: 'doubao',
  today: 'today',
  todaycn: 'today',
  todayintl: 'todayintl',
  modelscope: 'modelscope',
  modascope: 'modelscope',
  qiniu: 'qiniu',
  baizhi: 'baizhi',
  opencode: 'opencode',
  opencodeai: 'opencode',
  monkeycode: 'monkeycode',
  monkeycodeintl: 'monkeycodeintl',
}

/** 明显不是渠道 id 的顶层 key（备份里的标记位、格式串）。 */
const JUNK_KEYS = new Set([
  'format',
  'formats',
  'version',
  'schema',
  'app',
  'appname',
  'exportedat',
  'exportedatstr',
  'createdat',
  'updatedat',
  'meta',
  'settings',
  'config',
  'configs',
  'prefs',
  'preferences',
  'stats',
  'usage',
  'summary',
  'kind',
  'type',
  'enc',
  'kdf',
  'iter',
  'salt',
  'iv',
  'tag',
])

export function isJunkKey(key: string): boolean {
  return JUNK_KEYS.has(key.toLowerCase().replace(/[\s_\-.]/g, ''))
}

/** key 里带 `anon` 的，是「匿名通道」而不是带 Key 的账号。 */
export function isAnonKey(key: string): boolean {
  return /(^|[_\-.])anon(ymous)?([_\-.]|$)/i.test(key) || /_anon_/i.test(key)
}

/**
 * 把任意 key 收敛成渠道 id；认不出来返回空串（交由调用方决定怎么办）。
 * `qodercn_account_8684a004` → `qodercn`；`QODERCN_ACCOUNT_8684A004` → `qodercn`。
 */
export function normalizeProviderKey(raw: string): string {
  let k = String(raw ?? '').trim().replace(/^["']|["']$/g, '')
  if (!k) return ''
  // 有的备份写 `vault.qodercn` / `accounts/qodercn`
  k = k.split(/[\\/]/).pop() ?? k
  k = k.replace(/^(vault|accounts?|account|creds?|credentials?)\./i, '')
  // 去掉 `_account_<hex>` / `-accounts-<hex>` / `_anon_<hex>` / `__3` 这类尾巴
  k = k.replace(/[_.\-](accounts?|anon(?:ymous)?|creds?|credentials?|entries|entry|items?|item|login)[_.\-][0-9a-z]{3,}$/i, '')
  k = k.replace(/[_.\-\s](accounts?|anon(?:ymous)?)$/i, '')
  k = k.replace(/[_.\-][0-9a-f]{6,}$/i, '')
  const lower = k.toLowerCase().replace(/[\s.\-]+/g, '_').replace(/__+/g, '_').replace(/^_|_$/g, '')
  if (!lower) return ''
  if (IDS.has(lower)) return lower
  const noUnderscore = lower.replace(/_/g, '')
  if (IDS.has(noUnderscore)) return noUnderscore
  if (ALIASES[lower]) return ALIASES[lower]
  if (ALIASES[noUnderscore]) return ALIASES[noUnderscore]
  // 前缀命中（`qodercn_legacy_v2` → `qodercn`）
  for (const id of IDS) {
    if (lower.startsWith(`${id}_`) || lower.startsWith(`${id}-`)) return id
  }
  for (const [alias, id] of Object.entries(ALIASES)) {
    if (lower.startsWith(`${alias}_`) || lower.startsWith(`${alias}-`)) return id
  }
  return ''
}

/* ------------------------------ 凭据字段归一 ------------------------------ */

/** 规范化字段名 → 适配器认的 key（同一目标可以有多个写法）。 */
const FIELD_ALIASES: Record<string, string> = {
  token: 'token',
  authtoken: 'token',
  accesstoken: 'token',
  access: 'token',
  jwt: 'token',
  idtoken: 'token',
  sessiontoken: 'token',
  bearer: 'token',
  authorization: 'token',
  apikey: 'token',
  secretkey: 'token',
  refreshtoken: 'refreshToken',
  refresh: 'refreshToken',
  rt: 'refreshToken',
  drt: 'refreshToken',
  machineid: 'machineId',
  cosymachineid: 'machineId',
  deviceid: 'deviceId',
  userid: 'userId',
  uid: 'userId',
  cookie: 'cookie',
  cookies: 'cookie',
  cookieheader: 'cookie',
  session: 'session',
  sessionid: 'session',
  cloudidesession: 'session',
}

function squashKey(key: string): string {
  return key
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s._\-:]+/g, '')
}

function canonField(key: string): string {
  return FIELD_ALIASES[squashKey(key)] ?? ''
}

/** Cookie 数组 `[{name,value}]` / 对象 → `a=b; c=d` 字符串。 */
function cookieToHeader(v: unknown): string {
  if (typeof v === 'string') return v
  if (Array.isArray(v)) {
    const parts: string[] = []
    for (const it of v) {
      if (it && typeof it === 'object') {
        const o = it as Record<string, unknown>
        const name = typeof o.name === 'string' ? o.name : ''
        const value = typeof o.value === 'string' ? o.value : ''
        if (name && value) parts.push(`${name}=${value}`)
      } else if (typeof it === 'string' && it.includes('=')) {
        parts.push(it)
      }
    }
    return parts.join('; ')
  }
  if (v && typeof v === 'object') {
    return Object.entries(v as Record<string, unknown>)
      .filter(([, val]) => typeof val === 'string')
      .map(([k, val]) => `${k}=${String(val)}`)
      .join('; ')
  }
  return ''
}

/** 摊平一层嵌套（`auth.token` / `data.access_token`），值统一转字符串。 */
function flatten(o: unknown, prefix = '', out: Record<string, string> = {}, depth = 0): Record<string, string> {
  if (depth > 3 || !o || typeof o !== 'object') return out
  if (Array.isArray(o)) return out
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    if (v === null || v === undefined) continue
    if (typeof v === 'string') {
      if (v.trim()) out[prefix ? `${prefix}.${k}` : k] = v.trim()
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[prefix ? `${prefix}.${k}` : k] = String(v)
    } else if (Array.isArray(v) || typeof v === 'object') {
      const ck = cookieToHeader(v)
      if (ck && /cookie/i.test(k)) {
        out[prefix ? `${prefix}.${k}` : k] = ck
      } else {
        flatten(v, prefix ? `${prefix}.${k}` : k, out, depth + 1)
      }
    }
  }
  return out
}

/** 按值的样子猜它是哪种令牌（各家前缀都是稳定约定，比字段名可靠）。 */
function sniffInto(out: Record<string, string>, raw: string): void {
  const v = raw.trim()
  if (!v) return
  if (!out.refreshToken && /^drt-[A-Za-z0-9._\-]{8,}$/.test(v)) out.refreshToken = v
  else if (!out.token && /^dt-[A-Za-z0-9._\-]{8,}$/.test(v)) out.token = v
  else if (!out.token && /^mmoat_/.test(v)) out.token = v
  else if (!out.token && /^eyJ[\w-]+\.[\w-]+\./.test(v)) out.token = v
  else if (!out.token && /^sk-[A-Za-z0-9_\-]{16,}$/.test(v)) out.token = v
}

/**
 * 把一条凭据变成适配器能直接用的字段表。
 * 认不出来的字段原样保留（按原名），不丢数据。
 */
export function credFor(secret: string): Record<string, string> {
  const raw = String(secret ?? '').trim()
  const out: Record<string, string> = {}
  if (!raw) return out

  let parsed: unknown = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = null
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const flat = flatten(parsed)
    for (const [k, v] of Object.entries(flat)) {
      const canon = canonField(k)
      if (canon) {
        if (!out[canon]) out[canon] = v
        continue
      }
      if (!out[k]) out[k] = v
    }
    for (const v of Object.values(flat)) sniffInto(out, v)
  } else if (Array.isArray(parsed)) {
    const cookie = cookieToHeader(parsed)
    if (cookie) out.cookie = cookie
    for (const v of Object.values(flatten({ x: parsed }))) sniffInto(out, v)
  } else {
    // 裸字符串：先判是不是 Cookie 头（a=1; b=2 或单对 k=v），不能直接塞 token
    const text = raw.replace(/^cookie:\s*/i, '').trim()
    const isTokenPrefix = /^(eyJ[\w-]+\.[\w-]+\.|sk-|drt-|dt-|mmoat_)/.test(text)
    const looksCookie =
      !isTokenPrefix &&
      !/^eyJ[A-Za-z0-9_-]*\./.test(text) &&
      /^[^=;\s]+=[^;]*(;\s*[^=;\s]+=[^;]*)*$/.test(text) &&
      (/;\s*[^=;\s]+=/.test(text) || /^[A-Za-z_][\w.-]{1,40}=.{6,}$/.test(text)) &&
      !/^(client_?id|state|nonce|csrf|xsrf)=/i.test(text)
    if (looksCookie) {
      out.cookie = text
    } else {
      sniffInto(out, text)
      if (!out.token && !out.refreshToken && !out.cookie) out.token = text
      if (!out.apiKey && /^sk-[A-Za-z0-9_-]{16,}$/.test(text)) out.apiKey = text
    }
  }
  return out
}

/** 这条凭据里到底有没有可用的令牌（给界面提示用）。 */
export function hasUsableToken(cred: Record<string, string>): boolean {
  return !!(cred.token || cred.refreshToken)
}

/** 把凭据 JSON 规范化成 `credFor` 的结果串（非 JSON 原样返回）。 */
export function normalizeCredSecret(secret: string): string {
  const raw = String(secret ?? '').trim()
  if (!raw) return raw
  let parsed: unknown = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    return raw
  }
  if (!parsed || typeof parsed !== 'object') return raw
  const cred = credFor(raw)
  return JSON.stringify(cred)
}
