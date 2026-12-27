// AI-Center Loomy receipt v1
/**
 * 本机签到适配器：手机直接打各家官方接口，不需要 Hub 那台电脑。
 *
 * 移植自开源项目 **SigninHub**（Ayanguser/SigninHub，Kotlin，CC BY-NC-SA 4.0）的
 * `LocalCheckin.kt`。逻辑、常量、错误码语义都照它来 —— 那些常量是作者逆向官方客户端
 * 后逐条实测出来的，自己再猜一遍没有意义。**改动请回原仓库对一遍**。
 *
 * 目前接了 3 家（Jet Hub 渠道 id → SigninHub 平台）：
 *
 * | 渠道 | 平台 | 协议要点 |
 * |---|---|---|
 * | `trae` | Trae Solo | `Cloud-IDE-JWT` + 5 个设备头；status → claim 两次 POST |
 * | `qoder` / `qodercn` | Qoder | `Bearer dt-`／用 `drt-` 续期；GET campaigns → POST claim |
 * | `minimax` / `minimaxintl` | MiniMax Code | 本地算 `x-signature` / `yy` 签名 |
 *
 * 没接的（WorkBuddy / 华为码道 / 小浣熊 / Loomy / AStudio / 豆包…）各有各的坑：
 * 豆包要 WebView 页面签名、华为是三步 delivery→claim→confirm、WorkBuddy 要企业头。
 * 这些留给后续，别拿「能跑」糊弄成「都支持」。
 */
import { arr, http, num, obj, parseJson, sha256Hex, str } from './http'
import { md5 } from './md5'

export type CheckinStatus = 'success' | 'already' | 'fail'

export interface CheckinOutcome {
  status: CheckinStatus
  /** 给人看的一句话（含失败时该怎么做）。 */
  message: string
  /** 本次所得，如 `+100`；拿不到就空串。 */
  points?: string
  /** 上游给的连续天数；-1 = 没读到。 */
  streakDays?: number
  /** 由入池层回填：本次实际写入本机积分池的积分数（已签/重复/未写入均为 0）。 */
  addedCredits?: number
}

export type CheckinProviderId = 'trae' | 'qoder' | 'qodercn' | 'minimax' | 'minimaxintl'

export interface CredField {
  key: string
  label: string
  placeholder: string
  required?: boolean
  secret?: boolean
}

export interface CheckinSpec {
  id: CheckinProviderId
  name: string
  fields: CredField[]
  /** 字段填好之后，最少要满足哪几项之一（比如 Qoder 的 token 与 refreshToken 二选一）。 */
  anyOf?: string[]
  hint: string
}

export const CHECKIN_SPECS: readonly CheckinSpec[] = Object.freeze([
  {
    id: 'trae',
    name: 'Trae Solo',
    fields: [
      {
        key: 'token',
        label: 'Cloud-IDE-JWT',
        placeholder: 'eyJ… （Trae 客户端里的 JWT）',
        required: true,
        secret: true,
      },
      { key: 'session', label: 'X-Cloudide-Session（可选）', placeholder: '填了就能自动续期', secret: true },
      { key: 'deviceId', label: '设备号（可选）', placeholder: '留空会按 token 稳定派生' },
    ],
    hint: '设备号必须永久稳定：一个号一个设备号，换号就容易被 9074 风控。',
  },
  {
    id: 'qoder',
    name: 'Qoder（国内版）',
    fields: [
      { key: 'refreshToken', label: 'refreshToken（drt-，推荐）', placeholder: 'drt-…', secret: true },
      { key: 'token', label: 'accessToken（dt-）', placeholder: 'dt-…', secret: true },
      { key: 'machineId', label: 'Cosy-MachineId（可选）', placeholder: 'auth.machine-id' },
    ],
    anyOf: ['refreshToken', 'token'],
    hint: 'drt- 有效期约一年且可反复换，只填它就够长期签到。积分每天 10:00（UTC+8）刷新。',
  },
  {
    id: 'qodercn',
    name: 'Qoder（中国版）',
    fields: [
      { key: 'refreshToken', label: 'refreshToken（drt-，推荐）', placeholder: 'drt-…', secret: true },
      { key: 'token', label: 'accessToken（dt-）', placeholder: 'dt-…', secret: true },
      { key: 'machineId', label: 'Cosy-MachineId（可选）', placeholder: 'auth.machine-id' },
    ],
    anyOf: ['refreshToken', 'token'],
    hint: '与 Qoder 国际版是两个站，token 不通用。',
  },
  {
    id: 'minimax',
    name: 'MiniMax Code（中国版）',
    fields: [
      { key: 'token', label: '网页端 localStorage[\'_token\']', placeholder: '裸 token 或 mmoat_…', required: true, secret: true },
      { key: 'userId', label: 'userId', placeholder: '个人页里的用户 id', secret: true },
    ],
    hint: '桌面客户端的 token 以 mmoat_ 开头，走 Bearer；网页裸 token 走 token 头，两种都支持。',
  },
  {
    id: 'minimaxintl',
    name: 'MiniMax Code（国际版）',
    fields: [
      { key: 'token', label: '网页端 localStorage[\'_token\']', placeholder: '裸 token 或 mmoat_…', required: true, secret: true },
      { key: 'userId', label: 'userId', placeholder: '个人页里的用户 id', secret: true },
    ],
    hint: '国际版与国内版账号不互通，token 也不能混用。',
  },
])

export function checkinSpec(provider: string): CheckinSpec | undefined {
  return CHECKIN_SPECS.find((s) => s.id === provider)
}

export function isCheckinProvider(provider: string): boolean {
  return checkinSpec(provider) !== undefined
}

/* ------------------------------ Trae ------------------------------ */

const TRAE_CN = 'https://api.trae.cn'
const TRAE_INTL = 'https://api.trae.ai'
const TRAE_IDE_VERSION = '1.107.1'
const TRAE_OS_NAME = 'windows'
const TRAE_OS_VERSION = 'Windows 10 Pro for Workstations'
const TRAE_DEVICE_MODEL = '82RF'
const TRAE_UA = 'Trae/1.107.1'
const TRAE_STATUS_BODY = '{"req_source":1}'
const TRAE_STATUS_BODY_SOLO = '{"req_source":2}'
/** 9074 = ErrWorkRiskControlBanned（风控封禁），不是「设备没注册」（那是 9095）。 */
const TRAE_DEVICE_CODE = 9074
/** 9004 / 9095 = 今日已签到。 */
const TRAE_ALREADY_CODES = new Set([9004, 9095])
/** 凭据类错误：换成新 token 还能救。 */
const TRAE_AUTH_CODES = new Set([1001, 20405, 20101, 10101, 20403])

function traeHeaders(token: string, deviceId: string, global: boolean): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Cloud-IDE-JWT ${token}`,
    'X-User-Region': global ? 'global' : 'cn',
    'User-Agent': TRAE_UA,
    Origin: 'https://work.trae.cn',
    Referer: 'https://work.trae.cn/',
    'x-device-id': deviceId,
    'x-device-type': TRAE_OS_NAME,
    'x-os-version': TRAE_OS_VERSION,
    'x-app-version': TRAE_IDE_VERSION,
    'x-device-brand': TRAE_DEVICE_MODEL,
  }
}

function traeDeviceFailMsg(dev: string): string {
  return (
    '被 Trae 风控拦了（9074 = ErrWorkRiskControlBanned，不是「设备没注册」，那是 9095）。' +
    `当前设备号 ${dev}。` +
    '常见原因：账号还没正常用过就先来签到。建议先去 trae.cn 正常登录用一会儿，隔几小时再签；' +
    '期间不要改设备号、也不要反复点。'
  )
}

/** 由凭据确定性派生 16 位数字设备号：同一账号永远同一台「设备」。 */
async function deriveTraeDevice(seed: string): Promise<string> {
  const hex = await sha256Hex(`signhub-tre-dev:${seed.trim()}`)
  let digits = ''
  for (let i = 0; i < 8; i += 1) digits += String(parseInt(hex.slice(i * 2, i * 2 + 2), 16)).padStart(2, '0')
  return digits.padStart(16, '0').slice(-16)
}

function traeDeviceValid(v: string): boolean {
  return /^\d{6,}$/.test(v.trim())
}

async function runTrae(cred: Record<string, string>): Promise<CheckinOutcome> {
  const global = false
  let token = str(cred.token).trim()
  const session = str(cred.session).trim()
  if (!token) return { status: 'fail', message: '缺少 Cloud-IDE-JWT，去 Trae 客户端里取一份' }

  const seed = session || token
  let deviceId = str(cred.deviceId).trim()
  if (!traeDeviceValid(deviceId)) deviceId = await deriveTraeDevice(seed)

  const base = global ? TRAE_INTL : TRAE_CN

  async function call(path: string): Promise<{ status: number; text: string }> {
    let r = await http(`${base}${path}`, {
      method: 'POST',
      headers: traeHeaders(token, deviceId, global),
      body: TRAE_STATUS_BODY,
    })
    if (num(obj(parseJson(r.text))?.code, -1) === TRAE_DEVICE_CODE) {
      // 9074 时按 SOLO 口径（req_source=2）再发一次，服务端两种都收，成本只是一次请求
      const r2 = await http(`${base}${path}`, {
        method: 'POST',
        headers: traeHeaders(token, deviceId, global),
        body: TRAE_STATUS_BODY_SOLO,
      })
      if (num(obj(parseJson(r2.text))?.code, -1) !== TRAE_DEVICE_CODE) r = r2
    }
    return r
  }

  function needsRenew(r: { status: number; text: string }): boolean {
    if (r.status === 401 || r.status === 403) return true
    if (r.status < 200 || r.status > 299) return false
    return TRAE_AUTH_CODES.has(num(obj(parseJson(r.text))?.code, 0))
  }

  async function renew(): Promise<boolean> {
    if (!session) return false
    const r = await http(`${base}/cloudide/api/v3/common/GetUserToken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cloudide-Session': session },
      body: '{}',
    })
    const d = obj(parseJson(r.text))
    const fresh = str(obj(d?.data)?.token) || str(d?.token)
    if (fresh) {
      token = fresh
      return true
    }
    return false
  }

  let st = await call('/trae/api/v2/ug/checkin_credits/status')
  if (needsRenew(st)) {
    if (!(await renew())) {
      return { status: 'fail', message: '登录已过期（Trae 拒绝了这份 token），重新取一份；有 session 可填上自动续期' }
    }
    st = await call('/trae/api/v2/ug/checkin_credits/status')
    if (needsRenew(st)) return { status: 'fail', message: '换新后仍被拒绝，session 可能已过期' }
  }

  const body = obj(parseJson(st.text)) ?? {}
  let code = num(body.code, -1)
  if (code === TRAE_DEVICE_CODE && session) {
    if (await renew()) {
      st = await call('/trae/api/v2/ug/checkin_credits/status')
      code = num(obj(parseJson(st.text))?.code, -1)
    }
  }
  if (code !== 0 && !TRAE_ALREADY_CODES.has(code)) {
    if (TRAE_AUTH_CODES.has(code)) return { status: 'fail', message: `登录已过期（code=${code}），重新取 token` }
    if (code === TRAE_DEVICE_CODE) return { status: 'fail', message: traeDeviceFailMsg(deviceId) }
    return { status: 'fail', message: `上游失败 code=${code} ${str(body.message) || str(body.msg)}`.trim() }
  }

  const data = obj(body.data) ?? body
  if (TRAE_ALREADY_CODES.has(code) || data.checked_in === true) {
    return { status: 'already', message: '今日已签到' }
  }
  if (data.enable === false) return { status: 'fail', message: '该账号签到活动未开启（enable=false）' }

  const cl = await call('/trae/api/v2/ug/checkin_credits/claim')
  if (needsRenew(cl) && (await renew())) {
    const retry = await call('/trae/api/v2/ug/checkin_credits/claim')
    const cCode = num(obj(parseJson(retry.text))?.code, 0)
    if (cCode === 0 || TRAE_ALREADY_CODES.has(cCode)) {
      return finishClaim(retry.text)
    }
  }
  return finishClaim(cl.text)

  function finishClaim(text: string): CheckinOutcome {
    const doc = obj(parseJson(text)) ?? {}
    const cd = obj(doc.data) ?? doc
    const c = num(doc.code, 0)
    if (c !== 0 && !TRAE_ALREADY_CODES.has(c)) {
      if (c === TRAE_DEVICE_CODE) return { status: 'fail', message: traeDeviceFailMsg(deviceId) }
      return { status: 'fail', message: `领取失败 code=${c} ${str(doc.message) || str(doc.msg)}`.trim() }
    }
    if (TRAE_ALREADY_CODES.has(c)) return { status: 'already', message: '今日已签到' }
    const extra = num(cd.extra_credits, 0)
    const credits = num(cd.credits, 0)
    const gained = extra > 0 ? extra : credits
    return {
      status: 'success',
      message: gained > 0 ? `签到成功 · +${Math.round(gained)} 积分` : '签到成功',
      points: gained > 0 ? `+${Math.round(gained)}` : '',
    }
  }
}

/* ------------------------------ Qoder ------------------------------ */

/** Qoder 的客户端头（签到与余额查询共用）。 */
function qoderHeaders(token: string, machineId: string): Record<string, string> {
  const h: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
    'Cosy-ClientType': '10',
    'Cosy-Version': '0.3.3',
    'Cosy-MachineOS': 'windows',
    'User-Agent': 'Qoder',
  }
  if (machineId) h['Cosy-MachineId'] = machineId
  return h
}



async function runQoder(cred: Record<string, string>, region: 'cn' | 'intl'): Promise<CheckinOutcome> {
  const base = region === 'intl' ? 'https://openapi.qoder.sh' : 'https://openapi.qoder.com.cn'
  const machineId = str(cred.machineId).trim()
  let token = str(cred.token).trim()
  const refresh = str(cred.refreshToken).trim()

  const headers = (t: string) => qoderHeaders(t, machineId)

  async function renew(): Promise<boolean> {
    if (!refresh) return false
    const r = await http(`${base}/api/v1/deviceToken/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Qoder' },
      body: JSON.stringify({ refresh_token: refresh }),
    })
    if (r.status < 200 || r.status > 299) return false
    const d = obj(parseJson(r.text)) ?? {}
    const nt = str(d.device_token) || str(d.token)
    if (!nt) return false
    token = nt
    return true
  }

  if (!token) {
    if (!(await renew())) {
      // 说清楚「这条里到底有什么」，否则用户只会看到一句「缺少凭据」不知道从哪补
      const fields = Object.keys(cred).filter((k) => k !== 'secret').slice(0, 4).join(' / ')
      return {
        status: 'fail',
        message: `这条凭据里没有 dt- / drt- 令牌（读到字段：${fields || '无'}）。去「账号」页给这个号粘贴一份 refreshToken（drt- 开头）再签`,
      }
    }
  }

  let r = await http(`${base}/sash/api/v1/me/campaigns?clientType=10`, { headers: headers(token) })
  if ((r.status === 401 || r.status === 403) && (await renew())) {
    r = await http(`${base}/sash/api/v1/me/campaigns?clientType=10`, { headers: headers(token) })
  }
  if (r.status === 401 || r.status === 403) {
    return { status: 'fail', message: `凭据被拒绝（HTTP ${r.status}）：token 过期且续期没成功，重填 refreshToken` }
  }
  if (r.status !== 200) return { status: 'fail', message: `读取活动失败 HTTP ${r.status}：${r.text.slice(0, 120)}` }

  const doc = obj(parseJson(r.text)) ?? {}
  const campaigns = arr(doc.campaigns)
    .map((x) => obj(x))
    .filter((x): x is Record<string, unknown> => x !== null)
    .filter((x) => str(x.actionType) === 'CLAIM_BENEFIT')

  const amountOf = (o: Record<string, unknown>) => num(obj(o.benefit)?.amount, 0)
  const claimable = campaigns.filter((o) => str(o.claimStatus).toUpperCase() === 'CLAIMABLE')

  if (claimable.length === 0) {
    if (campaigns.length === 0) {
      return { status: 'already', message: '当前没有可领取的积分活动（没开窗或已结束）' }
    }
    const total = campaigns.reduce((s, o) => s + amountOf(o), 0)
    return { status: 'already', message: `今日已领取（本期 ${total} Credits）· 每天 10:00（UTC+8）刷新` }
  }

  let gained = 0
  const failed: string[] = []
  for (const cmp of claimable) {
    const id = str(cmp.campaignId)
    if (!id) continue
    const c = await http(`${base}/sash/api/v1/me/campaigns/${id}/claim`, {
      method: 'POST',
      headers: headers(token),
      body: '{}',
    })
    const b = obj(parseJson(c.text)) ?? {}
    const bizCode = b.code
    const bizOk = (bizCode === undefined || bizCode === 0 || bizCode === '0') && !str(b.error)
    if (c.status >= 200 && c.status <= 299 && bizOk) {
      const amt = num(obj(b.benefit)?.amount, 0)
      gained += amt > 0 ? amt : amountOf(cmp)
    } else if (c.status >= 200 && c.status <= 299) {
      failed.push(`${id}:业务失败 code=${String(bizCode)}`)
    } else {
      failed.push(`${id}:HTTP ${c.status}`)
    }
  }

  if (gained > 0) {
    return {
      status: 'success',
      message: `已领取 +${gained} Credits · 每天 10:00（UTC+8）刷新`,
      points: `+${gained}`,
    }
  }
  return { status: 'fail', message: `领取失败：${failed.join('；') || '上游未返回积分'}` }
}

/* ------------------------------ MiniMax ------------------------------ */

const MM_PATH_HOST = 'https://agent.minimax.cn'
const MM_APP_VERSION_CODE = '22201'
const MM_DESKTOP_VERSION = '3.1.16'
const MM_SIGNATURE_SALT = 'I*7Cf%WZ#S&%1RlZJ&C2'
const MM_YY_SUFFIX = 'ooui'
const MM_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 指纹：uuid / deviceId 都由账号派生，保证同一账号每次算出来一样。 */
async function mmFingerprint(userId: string, token: string): Promise<{ uuid: string; deviceId: string }> {
  const seed = userId.trim() || token.trim().slice(0, 32) || 'minimax'
  const ub = await sha256Hex(`signhub-minimax:${seed}`)
  const bytes = ub.slice(0, 32).split('').map((c, i) => {
    const v = parseInt(ub.slice(i * 2, i * 2 + 2), 16)
    return Number.isFinite(v) ? v : parseInt(c, 16)
  })
  // 按 RFC 4122 写版本位（v5）与变体位，否则上游可能当异常指纹
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const h = bytes.map((b) => b.toString(16).padStart(2, '0')).join('')
  const uuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`

  const db = await sha256Hex(`signhub-device:${seed}`)
  let n = 0n
  for (let i = 0; i < 8; i += 1) n = (n << 8n) | BigInt(parseInt(db.slice(i * 2, i * 2 + 2), 16))
  const deviceId = (n % 10_000_000_000_000_000n).toString().padStart(16, '0')
  return { uuid, deviceId }
}

async function mmQuery(userId: string, token: string, explicitDeviceId: string): Promise<{ query: string; nowMs: number }> {
  const fp = await mmFingerprint(userId, token)
  const nowMs = Date.now()
  const params: Array<[string, string]> = [
    ['device_platform', 'web'],
    ['biz_id', '3'],
    ['app_id', '3001'],
    ['version_code', MM_APP_VERSION_CODE],
    ['unix', String(nowMs)],
    ['timezone_offset', '28800'],
    ['is_desktop', '1'],
    ['desktop_version', MM_DESKTOP_VERSION],
    ['sys_language', 'zh'],
    ['lang', 'zh'],
    ['uuid', fp.uuid],
    ['device_id', explicitDeviceId.trim() || fp.deviceId],
    ['os_name', 'Windows'],
    ['browser_name', 'Chrome'],
    ['device_memory', '16'],
    ['cpu_core_num', '20'],
    ['browser_language', 'zh-CN'],
    ['browser_platform', 'Win32'],
    ['user_id', userId.trim() || '0'],
    ['screen_width', '1920'],
    ['screen_height', '1080'],
    ['client', 'desktop'],
  ]
  return { query: params.map(([k, v]) => `${k}=${v}`).join('&'), nowMs }
}

function mmHeaders(token: string, path: string, query: string, nowMs: number, body: string): Record<string, string> {
  const second = Math.floor(nowMs / 1000)
  const full = `${path}?${query}`
  const enc = encodeURIComponent(full)
  const yy = md5(`${enc}_${body || '{}'}${md5(String(nowMs))}${MM_YY_SUFFIX}`)
  const headers: Record<string, string> = {
    'User-Agent': MM_UA,
    Origin: 'https://agent.minimax.cn',
    Referer: 'https://agent.minimax.cn/',
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    yy,
    'x-timestamp': String(second),
    'x-signature': md5(`${second}${MM_SIGNATURE_SALT}${body}`),
    token,
  }
  // 桌面客户端 token（mmoat_）= Bearer；网页裸 token 只认 token 头
  if (token.startsWith('mmoat_')) headers.Authorization = `Bearer ${token}`
  return headers
}

async function runMinimax(cred: Record<string, string>): Promise<CheckinOutcome> {
  const token = str(cred.token).trim()
  const userId = str(cred.userId).trim()
  const deviceId = str(cred.deviceId).trim()
  if (!token) return { status: 'fail', message: '缺少 token：填网页端 localStorage[\'_token\'] 的值' }

  async function signed(path: string, body: string, isPost: boolean) {
    const { query, nowMs } = await mmQuery(userId, token, deviceId)
    const headers = mmHeaders(token, path, query, nowMs, body)
    const url = `${MM_PATH_HOST}${path}?${query}`
    const r = await http(url, { method: isPost ? 'POST' : 'GET', headers, body: isPost ? body || '{}' : undefined })
    return r
  }

  function unwrap(r: { status: number; text: string }): { data?: Record<string, unknown>; error?: string } {
    const doc = parseJson(r.text)
    if (!doc) {
      if (r.status === 401 || r.status === 403) {
        return { error: `token 无效或已过期（HTTP ${r.status}）：重新取一份 localStorage['_token']` }
      }
      return { error: `HTTP ${r.status}：${r.text.slice(0, 120)}` }
    }
    const br = obj(doc.base_resp)
    const sc = num(br?.status_code, 0)
    if (sc !== 0) return { error: `接口返回错误 ${sc}：${str(br?.status_msg)}`.trim() }
    const data = obj(doc.data)
    if (!data) {
      const errText = str(doc.error) || str(doc.message)
      if (r.status === 401 || r.status === 403) {
        return { error: `token 无效或已过期${errText ? `（${errText}）` : ''}：重新取一份 token` }
      }
      return { error: `响应缺少 data${errText ? `（${errText}）` : ''}` }
    }
    return { data }
  }

  function daysOf(panel: Record<string, unknown>): Array<Record<string, unknown>> {
    return arr(panel.days)
      .map((x) => obj(x))
      .filter((x): x is Record<string, unknown> => x !== null)
      .sort((a, b) => num(a.day_no) - num(b.day_no))
  }

  function streakOf(panel: Record<string, unknown>): number {
    const days = daysOf(panel)
    const idx = days.findIndex((d) => d.is_today === true)
    if (idx < 0) return 0
    const cur = num(days[idx].status)
    let start = idx
    if (cur !== 3) start = cur === 2 ? idx - 1 : -1
    let n = 0
    while (start >= 0 && num(days[start].status) === 3) {
      n += 1
      start -= 1
    }
    return n
  }

  const st = await signed('/minimax-cloud/api/v1/signin/status', '', false)
  const first = unwrap(st)
  if (!first.data) return { status: 'fail', message: first.error ?? '读取签到状态失败' }

  const today = daysOf(first.data).find((d) => d.is_today === true)
  if (today && num(today.status) === 3) {
    const n = streakOf(first.data)
    const done = num(today.points, 0)
    return {
      status: 'already',
      message: `今日已签到（第 ${num(today.day_no)} 天，${done} 分）${n > 0 ? ` · 连签 ${n} 天` : ''}`,
      // 已签也把「这一签值多少分」带出去，界面才能显示「今天 +N」；不会重复入池（只有 success 入池）
      points: done > 0 ? `+${done}` : '',
      streakDays: n,
    }
  }

  const cl = await signed('/minimax-cloud/api/v1/signin/claim', '{}', true)
  const second = unwrap(cl)
  if (!second.data) return { status: 'fail', message: second.error ?? '签到请求失败' }

  const result = num(second.data.claim_result, -1)
  const points = num(second.data.points, 0)
  const panel = obj(second.data.panel)
  const n = panel ? streakOf(panel) : 0
  if (result === 1) {
    return {
      status: 'success',
      message: `签到成功 +${points} 分（第 ${num(second.data.day_no)} 天）${n > 0 ? ` · 连签 ${n} 天` : ''}`,
      points: points > 0 ? `+${points}` : '',
      streakDays: n,
    }
  }
  if (result === 2) {
    return {
      status: 'already',
      message: `今日已签到（第 ${num(second.data.day_no)} 天，${points} 分）${n > 0 ? ` · 连签 ${n} 天` : ''}`,
      streakDays: n,
    }
  }
  return { status: 'fail', message: `签到未成功（claim_result=${result}）` }
}


/* ------------------------------ 上游余额（只读） ------------------------------ */

/**
 * 读「这个账号上游还剩多少积分」。
 *
 * 只认**真正存在的余额接口**（都是从上游 SigninHub 的 APK 里挖出来的路径）：
 * | 渠道 | 接口 |
 * |---|---|
 * | Trae | `POST /trae/api/v2/pay/ide_user_ent_usage`，退回 `/ug/checkin_credits/status` |
 * | Qoder / 中国版 | `GET /sash/api/v1/me/usage`，退回 `/sash/api/v2/me/usage` |
 * | MiniMax ×2 | `GET /minimax-cloud/api/v1/credit/details`（与签到同一套签名） |
 * | Loomy | `GET https://loomy.xunfei.cn/api/workspace/auth/points-summary` |
 *
 * 拿不到就如实说「读不到」，**绝不猜一个数字**；同时把上游原始返回带出去（截断），
 * 方便对着字段名再调。
 */
export interface NumCand {
  k: string
  v: number
}

import { parseLoomy, type LoomyParts } from '../loomy-points'
export interface BalanceOutcome {
  parts?: LoomyParts
  status: 'ok' | 'unknown' | 'fail'
  amount?: number
  /** credit = 积分；token = Token 额度（两个口径不能相加）。默认 credit。 */
  unit?: 'credit' | 'token'
  message: string
  raw?: string
  /** 上游返回里所有数字字段（路径: 值），用来核对「我取的这个数是不是用户看到的那个」。 */
  candidates?: NumCand[]
}

const BALANCE_KEYS = [
  'total_credits',
  'totalCredits',
  'credits_remaining',
  'remaining_credits',
  'remain_credits',
  'available_points',
  'availablePoints',
  'current_points_balance',
  'credit_balance',
  'balance',
  'total_balance',
  'totalBalance',
  'total_points',
  'totalPoints',
  'credits',
  'credit',
  'points',
  'daily_credit',
]

function numOf(o: Record<string, unknown>, keys: string[]): number | null {
  for (const k of keys) {
    const v = o[k]
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  }
  return null
}

/** 在返回体里按「可信字段名优先、再往里挖」找余额；找不到返回 null。 */
export function pickBalance(node: unknown, depth = 0): number | null {
  if (depth > 3) return null
  const o = obj(node)
  if (o) {
    const direct = numOf(o, BALANCE_KEYS)
    if (direct !== null) return direct
    // 形如 credits: [{amount, remain}] 的礼包数组：把 remain 加起来
    for (const [k, v] of Object.entries(o)) {
      if (Array.isArray(v) && /credit|package|point/i.test(k)) {
        let sum = 0
        let hit = false
        for (const it of v) {
          const io = obj(it)
          if (!io) continue
          const n = numOf(io, ['remain', 'remaining', 'amount', 'balance', 'credits_amount', 'remain_amount'])
          if (n !== null) {
            sum += n
            hit = true
          }
        }
        if (hit) return sum
      }
    }
    for (const v of Object.values(o)) {
      const hit = pickBalance(v, depth + 1)
      if (hit !== null) return hit
    }
  }
  if (Array.isArray(node)) {
    for (const it of node) {
      const hit = pickBalance(it, depth + 1)
      if (hit !== null) return hit
    }
  }
  return null
}

/** 把返回体里的数字字段摊平成 `路径: 值`，最多 14 条（够对照，又不会把界面撑爆）。 */
export function collectNumbers(node: unknown, prefix = '', out: NumCand[] = [], depth = 0): NumCand[] {
  if (out.length >= 14 || depth > 3) return out
  const o = obj(node)
  if (o) {
    for (const [k, v] of Object.entries(o)) {
      const path = prefix ? `${prefix}.${k}` : k
      if (typeof v === 'number' && Number.isFinite(v)) out.push({ k: path, v })
      else if (typeof v === 'string' && v.trim() !== '' && v.length < 18 && Number.isFinite(Number(v))) {
        out.push({ k: path, v: Number(v) })
      } else if (v && typeof v === 'object') collectNumbers(v, path, out, depth + 1)
      if (out.length >= 14) return out
    }
    return out
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < Math.min(node.length, 4); i += 1) collectNumbers(node[i], `${prefix}[${i}]`, out, depth + 1)
  }
  return out
}

export function pickBalanceDetail(node: unknown): { amount: number | null; candidates: NumCand[] } {
  return { amount: pickBalance(node), candidates: collectNumbers(node) }
}

function clip(text: string, n = 400): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 这家有没有可读的余额接口（没有就别去刷，免得刷出一堆「不支持」）。 */
export function hasBalanceProbe(provider: string): boolean {
  return [
    'trae',
    'qoder',
    'qodercn',
    'minimax',
    'minimaxintl',
    'loomy',
    'raccoon',
    'lobsterai',
    'deveco',
  ].includes(provider)
}

export async function probeLocalBalance(
  provider: string,
  cred: Record<string, string>,
): Promise<BalanceOutcome> {
  try {
    switch (provider) {
      case 'trae':
        return await probeTraeBalance(cred)
      case 'qoder':
        return await probeQoderBalance(cred, 'intl')
      case 'qodercn':
        return await probeQoderBalance(cred, 'cn')
      case 'minimax':
      case 'minimaxintl':
        return await probeMinimaxBalance(cred)
      case 'loomy':
        return await probeLoomyBalance(cred)
      case 'raccoon':
        return await probeRaccoonBalance(cred)
      case 'lobsterai':
        return await probeLobsteraiBalance(cred)
      case 'deveco':
        return await probeDevecoBalance(cred)
      default:
        return { status: 'fail', message: `「${provider}」没有公开的余额接口，本机读不到` }
    }
  } catch (e) {
    return { status: 'fail', message: e instanceof Error ? e.message : String(e) }
  }
}

/** 从各种凭据形态里取一个 Bearer 令牌（不同渠道字段名不一样）。 */
function bearerOf(cred: Record<string, string>): string {
  for (const k of ['access_token', 'accessToken', 'token', 'id_token', 'refreshToken']) {
    const v = str(cred[k]).trim()
    if (v && !v.startsWith('{')) return v
  }
  return ''
}

function numOrNull(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v.trim()))) return Number(v.trim())
  return null
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/* 以下四个解析照 dsh-providers-hub（JetHub）的实现逐条对齐：
   小包不猜、数组要全量求和、读不到就说读不到。 */

/**
 * TRAE：`POST /trae/api/v2/pay/ide_user_ent_usage`，body `{"require_usage":true,"req_source":2}`。
 * 余额 = Σ(`entitlement_base_info.quota.credits_limit` − `usage.credits_amount`)，只算 limit>0 的包。
 * 空数组 = 真的 0（服务端清空），不是「查不到」。
 */
async function probeTraeBalance(cred: Record<string, string>): Promise<BalanceOutcome> {
  const token = str(cred.token).trim()
  if (!token) return { status: 'fail', message: '缺少 Cloud-IDE-JWT，读不到余额' }
  const session = str(cred.session).trim()
  let deviceId = str(cred.deviceId).trim()
  if (!traeDeviceValid(deviceId)) deviceId = await deriveTraeDevice(session || token)
  const headers = traeHeaders(token, deviceId, false)

  const usage = await http(`${TRAE_CN}/trae/api/v2/pay/ide_user_ent_usage`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ require_usage: true, req_source: 2 }),
  })
  if (usage.status >= 200 && usage.status <= 299) {
    const doc = parseJson(usage.text)
    const top = obj(doc) ?? {}
    if (Array.isArray(top.user_entitlement_pack_list)) {
      let total = 0
      let packs = 0
      let incomplete = false
      for (const it of arr(top.user_entitlement_pack_list)) {
        const entry = obj(it)
        if (!entry) continue
        const base = obj(entry.entitlement_base_info)
        if (!base) continue
        const quota = obj(base.quota)
        if (!quota) continue
        const limit = numOrNull(quota.credits_limit) ?? 0
        if (limit <= 0) continue
        const usageObj = obj(entry.usage)
        const used = usageObj ? numOrNull(usageObj.credits_amount) : null
        const directRemain = numOrNull(quota.credits_remaining) ?? numOrNull(quota.remaining)
        if (directRemain !== null) {
          total += Math.max(0, directRemain)
          packs += 1
          continue
        }
        // 只有 credits_limit 上限、没有已用量字段时，绝不能把上限当成剩余余额
        if (used === null) { incomplete = true; continue }
        total += Math.max(0, limit - used)
        packs += 1
      }
      if (incomplete) {
        return {
          status: 'unknown',
          amount: undefined,
          message: packs > 0 ? `部分额度包缺少已用量字段（另 ${packs} 个可识别额度约 ${round2(total)} 仅作参考，不计入实时合计）` : '额度包只有上限字段、缺少已用量，余额标为未知（不拿上限冒充余额）',
          raw: clip(usage.text),
          candidates: collectNumbers(top),
        }
      }
      return {
        status: 'ok',
        amount: round2(total),
        message: packs ? `读自 ide_user_ent_usage（${packs} 个额度包）` : '额度包列表为空：这个号真的没有额度了',
        raw: clip(usage.text),
        candidates: collectNumbers(top),
      }
    }
  }

  // 退回签到状态端点：它带今天签到奖励 credits 和累计 total_credits
  const st = await http(`${TRAE_CN}/trae/api/v2/ug/checkin_credits/status`, {
    method: 'POST',
    headers,
    body: TRAE_STATUS_BODY,
  })
  const doc = parseJson(st.text)
  const raw = obj(doc) ?? {}
  const code = numOrNull(raw.code) ?? -1
  if (st.status === 401 || st.status === 403 || TRAE_AUTH_CODES.has(code)) {
    return { status: 'fail', message: '登录已过期，读不到余额：重新取一份 token', raw: clip(st.text) }
  }
  const totalCredits = numOrNull(raw.total_credits)
  const daily = numOrNull(raw.credits)
  if (totalCredits !== null || daily !== null) {
    return {
      status: 'ok',
      amount: totalCredits ?? daily ?? 0,
      message: totalCredits !== null ? '读自 checkin_credits/status 的 total_credits' : '读自签到状态里的当日 credits',
      raw: clip(st.text),
      candidates: collectNumbers(raw),
    }
  }
  return {
    status: 'unknown',
    message: '上游返回里没有可识别的余额字段（Trae 只回了签到状态）',
    raw: clip(st.text),
    candidates: collectNumbers(raw),
  }
}

/**
 * Qoder：`GET {openApiBase}/sash/api/v2/me/usage` → `qoderUsage`
 * 余额 = userQuota + addOnQuota + dedicatedResourcePackages[] + orgResourcePackage 的 remaining 之和。
 */
async function probeQoderBalance(cred: Record<string, string>, region: 'cn' | 'intl'): Promise<BalanceOutcome> {
  const base = region === 'intl' ? 'https://openapi.qoder.sh' : 'https://openapi.qoder.com.cn'
  let token = str(cred.token).trim()
  const refresh = str(cred.refreshToken).trim()
  const machineId = str(cred.machineId).trim()

  if (!token && refresh) {
    const r = await http(`${base}/api/v1/deviceToken/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Qoder' },
      body: JSON.stringify({ refresh_token: refresh }),
    })
    const d = obj(parseJson(r.text)) ?? {}
    token = str(d.device_token) || str(d.token)
  }
  if (!token) return { status: 'fail', message: '缺少 dt- / drt- 令牌，读不到余额' }

  for (const path of ['/sash/api/v2/me/usage', '/sash/api/v1/me/usage']) {
    const r = await http(`${base}${path}`, { headers: qoderHeaders(token, machineId) })
    if (r.status === 401 || r.status === 403) {
      return { status: 'fail', message: `令牌被拒绝（HTTP ${r.status}），重新粘贴 drt- 后再刷`, raw: clip(r.text) }
    }
    if (r.status < 200 || r.status > 299) continue
    const doc = parseJson(r.text)
    const root = obj(doc) ?? {}
    const usage = obj(root.qoderUsage)
    if (usage) {
      let total = 0
      let packs = 0
      let incomplete = false
      const take = (quota: Record<string, unknown> | null) => {
        if (!quota) return
        const remainingRaw = numOrNull(quota.remaining)
        const usedRaw = numOrNull(quota.used)
        const cap = numOrNull(quota.total) ?? numOrNull(quota.cap)
        if (remainingRaw === null && cap === null && usedRaw === null) return
        if (remainingRaw === null && usedRaw === null) { incomplete = true; return }
        const remain = remainingRaw !== null ? Math.max(0, remainingRaw) : Math.max(0, (cap ?? 0) - (usedRaw ?? 0))
        total += remain
        packs += 1
      }
      take(obj(usage.userQuota))
      take(obj(usage.addOnQuota))
      for (const it of arr(usage.dedicatedResourcePackages)) take(obj(it))
      take(obj(usage.orgResourcePackage))
      if (incomplete) {
        return {
          status: 'unknown',
          amount: undefined,
          message: `额度包缺少已用量(used)字段，不能拿上限冒充剩余（已识别 ${packs} 包约 ${round2(total)} 仅作参考，不计入实时合计）`,
          raw: clip(r.text),
          candidates: collectNumbers(usage),
        }
      }
      if (packs > 0) {
        return {
          status: 'ok',
          amount: round2(total),
          message: `读自 ${path}（${packs} 个额度包）`,
          raw: clip(r.text),
          candidates: collectNumbers(usage),
        }
      }
      return {
        status: 'unknown',
        message: '有 qoderUsage 但一个额度包都没解析出来（企业版可能不下发数字）',
        raw: clip(r.text),
        candidates: collectNumbers(usage),
      }
    }
    const det = pickBalanceDetail(root.data ?? root)
    if (det.amount !== null) {
      return { status: 'ok', amount: det.amount, message: `读自 ${path}`, raw: clip(r.text), candidates: det.candidates }
    }
    if (path === '/sash/api/v1/me/usage') {
      return {
        status: 'unknown',
        message: '响应里没有 qoderUsage，也没挖到余额字段',
        raw: clip(r.text),
        candidates: det.candidates,
      }
    }
  }
  return { status: 'fail', message: '余额接口都没通（可能账号还没开通/接口变了）' }
}

/**
 * MiniMax：`GET /minimax-cloud/api/v1/credit/details?page_size=100`
 * 余额 = Σ `details[].remaining_amount`（默认只回 20 个包，必须带 page_size 才不漏）。
 */
async function probeMinimaxBalance(cred: Record<string, string>): Promise<BalanceOutcome> {
  const token = str(cred.token).trim()
  const userId = str(cred.userId).trim()
  const deviceId = str(cred.deviceId).trim()
  if (!token) return { status: 'fail', message: '缺少 token，读不到余额' }
  const path = '/minimax-cloud/api/v1/credit/details'
  const { query, nowMs } = await mmQuery(userId, token, deviceId)

  const attempt = async (q: string) => {
    const headers = mmHeaders(token, path, q, nowMs, '')
    return http(`${MM_PATH_HOST}${path}?${q}`, { headers })
  }
  let r = await attempt(`${query}&page_size=100`)
  if (r.status < 200 || r.status > 299) r = await attempt(query)
  if (r.status === 401 || r.status === 403) {
    return { status: 'fail', message: `token 无效或已过期（HTTP ${r.status}）`, raw: clip(r.text) }
  }
  if (r.status < 200 || r.status > 299) {
    return { status: 'fail', message: `余额接口 HTTP ${r.status}`, raw: clip(r.text) }
  }
  const doc = parseJson(r.text)
  const top = obj(doc) ?? {}
  const br = obj(top.base_resp)
  const sc = numOrNull(br?.status_code) ?? 0
  if (sc !== 0) {
    return { status: 'fail', message: `接口返回错误 ${sc}：${str(br?.status_msg)}`, raw: clip(r.text) }
  }
  // 这个接口是平铺的：details / total_count 与 base_resp 同级，没有 data
  const details = Array.isArray(top.details) ? top.details : null
  const totalCount = numOrNull(top.total_count)
  if (!details && totalCount === null) {
    return {
      status: 'unknown',
      message: '响应形状不对（既没 details 也没 total_count），可能改版了',
      raw: clip(r.text),
      candidates: collectNumbers(top),
    }
  }
  let total = 0
  let packs = 0
  let missingAmount = 0
  for (const it of details ?? []) {
    const row = obj(it)
    if (!row) { missingAmount += 1; continue }
    const remain = numOrNull(row.remaining_amount)
    if (remain === null) { missingAmount += 1; continue }
    total += Math.max(0, remain)
    packs += 1
  }
  const truncated = totalCount !== null && details !== null && details.length < totalCount
  if (truncated || missingAmount > 0) {
    return {
      status: 'unknown',
      amount: undefined,
      message: `积分包未拉齐/字段不全（声明 ${totalCount ?? '未知'} 条，实收 ${details?.length ?? 0} 行，解析到 ${packs} 包合计 ${round2(total)} 仅作部分参考，不计入实时合计）`,
      raw: clip(r.text),
      candidates: collectNumbers(top),
    }
  }
  return {
    status: 'ok',
    amount: round2(total),
    message: `读自 credit/details（${packs} 个积分包）`,
    raw: clip(r.text),
    candidates: collectNumbers(top),
  }
}

/**
 * Loomy：两条路都试，谁通算谁的。
 * 1. `GET https://loomy.xunfei.cn/api/workspace/auth/points-summary`（网页自己用的接口，**认 Cookie**）——
 *    应用内登录抓到的就是 Cookie，所以先走这条；
 * 2. `GET https://loomyad.xunfei.cn/api/v1/points/records`，头 `token: <access_token>`（不是 Bearer）——
 *    抓登录时顺手从页面 localStorage 里带出来的令牌，走这条。
 * 两个池：`balance`（永久）+ `dailyBalance`（每日赠送，消耗后不回补），合计优先用 `availableBalance`。
 * 两条都不通就如实说读不到，绝不猜数字。
 */
async function probeLoomyBalance(cred: Record<string, string>): Promise<BalanceOutcome> {
  const token = bearerOf(cred)
  const cookie = str(cred.cookie).trim()
  if (!token && !cookie) {
    return { status: 'fail', message: '缺少 Loomy 的登录态（既没有 Cookie 也没有 access_token），重新登录后再刷' }
  }
  const attempts: Array<{ url: string; headers: Record<string, string>; label: string }> = []
  if (cookie) {
    attempts.push({
      url: 'https://loomy.xunfei.cn/api/workspace/auth/points-summary',
      headers: { Accept: 'application/json', Cookie: cookie, ...(token ? { token } : {}) },
      label: 'points-summary',
    })
  }
  if (token) {
    attempts.push({
      url: 'https://loomyad.xunfei.cn/api/v1/points/records?pageNo=1&pageSize=1&recordType=all',
      headers: { Accept: 'application/json', token },
      label: 'points/records',
    })
  }
  let last: BalanceOutcome = { status: 'fail', message: '没请求成功' }
  for (const at of attempts) {
    const out = await loomyOnce(at)
    if (out.status === 'ok') return out
    if (out.parts?.longTerm != null || out.parts?.today != null) return out
    if (out.message.includes('过于频繁')) return out
    last = out
  }
  return last
}

async function loomyOnce(at: { url: string; headers: Record<string, string>; label: string }): Promise<BalanceOutcome> {
  try {
    const r = await http(at.url, { headers: at.headers })
    return parseLoomy(r.status, parseJson(r.text))
  } catch {
    return {status:'fail',message:'余额请求未完成，请检查网络后重试'}
  }
}

/** 商汤 Raccoon：`GET /api/web/points/v1/balance` → `data.available_points`。 */
async function probeRaccoonBalance(cred: Record<string, string>): Promise<BalanceOutcome> {
  const token = bearerOf(cred)
  if (!token) return { status: 'fail', message: '缺少 access_token，读不到余额' }
  const r = await http('https://xiaohuanxiong.com/api/web/points/v1/balance', {
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
  })
  if (r.status === 401 || r.status === 403) {
    return { status: 'fail', message: `凭据被拒绝（HTTP ${r.status}），重新登录后再刷`, raw: clip(r.text) }
  }
  if (r.status < 200 || r.status > 299) {
    return { status: 'fail', message: `余额接口 HTTP ${r.status}`, raw: clip(r.text) }
  }
  const doc = parseJson(r.text)
  const top = obj(doc) ?? {}
  const data = obj(top.data) ?? top
  const available = numOrNull(data.available_points)
  if (available === null) {
    return {
      status: 'unknown',
      message: '响应里没有 available_points',
      raw: clip(r.text),
      candidates: collectNumbers(data),
    }
  }
  const daily = numOrNull(data.daily_points)
  const reward = numOrNull(data.reward_points)
  return {
    status: 'ok',
    amount: round2(Math.max(0, available)),
    message: `读自 points/balance（奖励 ${reward ?? '?'} · 每日 ${daily ?? '?'}）`,
    raw: clip(r.text),
    candidates: collectNumbers(data),
  }
}

/** 有道 LobsterAI：`GET /api/user/profile-summary` → `data.totalCreditsRemaining`（取不到就用明细求和）。 */
async function probeLobsteraiBalance(cred: Record<string, string>): Promise<BalanceOutcome> {
  const token = bearerOf(cred)
  if (!token) return { status: 'fail', message: '缺少 access_token，读不到余额' }
  const r = await http('https://lobsterai-server.youdao.com/api/user/profile-summary', {
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
  })
  if (r.status === 401 || r.status === 403) {
    return { status: 'fail', message: `凭据被拒绝（HTTP ${r.status}），重新登录后再刷`, raw: clip(r.text) }
  }
  if (r.status < 200 || r.status > 299) {
    return { status: 'fail', message: `余额接口 HTTP ${r.status}`, raw: clip(r.text) }
  }
  const doc = parseJson(r.text)
  const top = obj(doc) ?? {}
  const data = obj(top.data) ?? top
  const parsed = numOrNull(data.totalCreditsRemaining)
  let sum = 0
  let packs = 0
  for (const it of arr(data.creditItems)) {
    const row = obj(it)
    if (!row) continue
    const remain = numOrNull(row.creditsRemaining)
    if (remain === null) continue
    const exp = str(row.expiresAt)
    const expMs = exp ? Date.parse(exp.replace(' ', 'T')) : NaN
    if (Number.isFinite(expMs) && Date.now() >= expMs) continue
    sum += Math.max(0, remain)
    packs += 1
  }
  if (parsed === null && packs === 0) {
    return {
      status: 'unknown',
      message: '响应里没有 totalCreditsRemaining，也没有可用的积分明细',
      raw: clip(r.text),
      candidates: collectNumbers(data),
    }
  }
  return {
    status: 'ok',
    amount: round2(Math.max(0, parsed ?? sum)),
    message: parsed !== null ? '读自 profile-summary 的 totalCreditsRemaining' : `明细合计（${packs} 个包）`,
    raw: clip(r.text),
    candidates: collectNumbers(data),
  }
}

/**
 * 华为 DevEco：`POST /codeGenie/credit/query` → `data.availableCredit`（积分）。
 * 上游表明「积分未启用/未部署/网关拒绝」时，照官方客户端回退到 Token 配额窗口
 * `POST /sse/codeGenie/queryUsageQuota`（必带 `Chat-Id`）：
 * `data.userHourly/userWeekly/userMonthly` 各自是 `{enabled, usage:{模型:{used,total}}}`，
 * 逐模型求和得窗口的 used/total，**取最宽窗口**算剩余（几个窗口是同一消耗的不同粒度，不能相加）。
 */
async function probeDevecoBalance(cred: Record<string, string>): Promise<BalanceOutcome> {
  const token = bearerOf(cred)
  if (!token) return { status: 'fail', message: '缺少 access_token，读不到余额' }
  const headers: Record<string, string> = {
    Accept: '*/*',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  }
  const r = await http('https://cn.devecostudio.huawei.com/codeGenie/credit/query', { method: 'POST', headers })
  const doc = parseJson(r.text)
  const top = obj(doc) ?? {}
  const code = numOrNull(top.code)
  const needFallback =
    r.status === 409 ||
    r.status === 404 ||
    r.status === 501 ||
    r.status === 401 ||
    code === 409 ||
    code === 124002
  if (r.status >= 200 && r.status <= 299 && !needFallback && code === 200) {
    const available = numOrNull(obj(top.data)?.availableCredit)
    if (available !== null) {
      return {
        status: 'ok',
        amount: round2(Math.max(0, available)),
        unit: 'credit',
        message: '读自 credit/query 的 availableCredit（积分）',
        raw: clip(r.text),
        candidates: collectNumbers(obj(top.data) ?? top),
      }
    }
  }
  if (r.status === 401 || r.status === 403) {
    if (!needFallback) {
      return { status: 'fail', message: `凭据被拒绝（HTTP ${r.status}），重新登录后再刷`, raw: clip(r.text) }
    }
  }
  if (!needFallback && code !== null && code !== 200) {
    return { status: 'fail', message: `业务码 ${code}：${str(top.message)}`, raw: clip(r.text) }
  }

  // 回退：Token 配额窗口
  const chatId = Array.from({ length: 32 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('')
  const q = await http('https://cn.devecostudio.huawei.com/sse/codeGenie/queryUsageQuota', {
    method: 'POST',
    headers: { ...headers, 'Chat-Id': chatId },
  })
  if (q.status < 200 || q.status > 299) {
    return {
      status: 'fail',
      message: `积分不可用（HTTP ${r.status}），Token 配额也没读到（HTTP ${q.status}）`,
      raw: clip(q.text),
    }
  }
  const qdoc = parseJson(q.text)
  const qtop = obj(qdoc) ?? {}
  const qdata = obj(qtop.data)
  if (!qdata) {
    return { status: 'unknown', message: '配额响应里没有 data', raw: clip(q.text), candidates: collectNumbers(qtop) }
  }
  const windows: Array<{ name: string; used: number; limit: number }> = []
  for (const [key, label] of [
    ['userHourly', '本小时'],
    ['userWeekly', '本周'],
    ['userMonthly', '本月'],
  ] as Array<[string, string]>) {
    const w = obj(qdata[key])
    if (!w) continue
    if (w.enabled !== undefined && w.enabled !== true) continue
    const usage = obj(w.usage)
    if (!usage) continue
    let usedSum = 0
    let totalSum = 0
    for (const v of Object.values(usage)) {
      const row = obj(v)
      if (!row) continue
      const used = numOrNull(row.used)
      const total = numOrNull(row.total)
      if (used === null || total === null) continue
      usedSum += used
      totalSum += total
    }
    if (totalSum <= 0) continue
    windows.push({ name: label, used: usedSum, limit: totalSum })
  }
  if (!windows.length) {
    return {
      status: 'unknown',
      message: '配额响应里没有可用的时间窗（可能账号没启用 Token 配额）',
      raw: clip(q.text),
      candidates: collectNumbers(qdata),
    }
  }
  const widest = windows.reduce((a, w) => (w.limit > a.limit ? w : a))
  return {
    status: 'ok',
    amount: round2(Math.max(0, widest.limit - widest.used)),
    unit: 'token',
    message: `读自 queryUsageQuota：${widest.name}窗口 ${Math.round(widest.used)} / ${Math.round(widest.limit)} tokens`,
    raw: clip(q.text),
    candidates: collectNumbers(qdata),
  }
}

/* ------------------------------ 入口 ------------------------------ */


/** 跑一次签到。**不抛异常**：任何失败都收成 `fail` + 人话。 */
export async function runLocalCheckin(
  provider: string,
  cred: Record<string, string>,
): Promise<CheckinOutcome> {
  try {
    switch (provider) {
      case 'trae':
        return await runTrae(cred)
      case 'qoder':
        return await runQoder(cred, 'intl')
      case 'qodercn':
        return await runQoder(cred, 'cn')
      case 'minimax':
      case 'minimaxintl':
        return await runMinimax(cred)
      default:
        return { status: 'fail', message: `还没接「${provider}」的本机签到` }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { status: 'fail', message: `网络或解析错误：${msg}` }
  }
}
