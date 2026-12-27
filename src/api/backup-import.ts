/**
 * 「什么备份都能试着吃一口」的宽容导入器。
 *
 * 起因：用户从**电脑端 JetHub** 导出的备份（`dsh-xxx-backup-*.json`）在手机上被
 * 一句「这不是 AI聚合中心 导出的备份文件」挡回去。凭什么挡 —— 那是同一个人的
 * 账号池，格式不同而已。这里改成先**认结构**，认不出来再报**具体看到了什么**，
 * 而不是甩一句不支持。
 *
 * 支持的形态（按优先级）：
 *  1. 本 App 整机备份 `kind:'aicenter-backup'`（明文 / 加密信封）
 *  2. 本 App 旧版保险箱 `kind:'jethub-vault'` / `'jethub-vault-payload'`
 *  3. 任意加密信封：只要带 `salt` + `iv` + `data`，就按 PBKDF2-SHA256 + AES-GCM 试解，
 *     迭代次数取文件里的 `iter`（缺省 21 万）
 *  4. 任意「账号数组/映射」：`accounts / items / vault / entries / cookies / providers / data…`
 *     按字段名嗅出 provider / 凭据 / 昵称，一条条搬进本机保险箱
 *  5. 纯 base64 文本：先看是不是 gzip（解开再认），否则判定为加密二进制并明确告知
 */
import type { VaultKind } from './vault'
import type { BackupEnvelope, BackupPayload } from './backup'
import { credFor, isAnonKey, isJunkKey, normalizeCredSecret, normalizeProviderKey } from './provider-alias'

export interface LooseRecord {
  provider: string
  nickname: string
  kind: VaultKind
  secret: string
  note?: string
  createdAt?: number
  /** 备份记录里自带的积分/额度数字（JetHub 那种账号表会存），搬过来先当「快照」显示。 */
  balance?: number
}

export type Analysis =
  | { kind: 'full'; payload: BackupPayload }
  | { kind: 'enc'; envelope: BackupEnvelope; label: string }
  | { kind: 'legacy-plain'; count: number }
  | { kind: 'legacy-enc' }
  | { kind: 'loose'; label: string; records: LooseRecord[] }
  | { kind: 'bad'; msg: string; diag?: string }

/* ------------------------------ 小工具 ------------------------------ */

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function b64decodeAny(str: string): Uint8Array | null {
  const s = str.replace(/\s+/g, '')
  if (!s || !/^[A-Za-z0-9+/=_-]+$/.test(s)) return null
  try {
    const norm = s.replace(/-/g, '+').replace(/_/g, '/')
    const bin = atob(norm + '='.repeat((4 - (norm.length % 4)) % 4))
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

async function maybeGunzip(bytes: Uint8Array): Promise<string | null> {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return null
  const Ctor = (globalThis as unknown as { DecompressionStream?: new (f: string) => unknown }).DecompressionStream
  if (!Ctor) return null
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new Ctor('gzip') as never)
    return await new Response(stream).text()
  } catch {
    return null
  }
}

function looksEncrypted(bytes: Uint8Array): boolean {
  // 加密/随机数据没有可打印结构：统计可打印字符占比
  let printable = 0
  const n = Math.min(bytes.length, 512)
  for (let i = 0; i < n; i++) {
    const b = bytes[i]
    if (b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127)) printable += 1
  }
  return n > 0 && printable / n < 0.85
}

/** 给用户看的「我到底看到了什么」，值一律不露。 */
export function describeShape(v: unknown, depth = 0): string {
  const pad = '  '.repeat(depth)
  if (v === null) return 'null'
  if (Array.isArray(v)) {
    const head = v.length ? describeShape(v[0], depth + 1) : '—'
    return `数组(${v.length}) ${v.length && depth < 1 ? `[\n${pad}  ${head}\n${pad}]` : ''}`.trim()
  }
  const o = asObj(v)
  if (!o) {
    if (typeof v === 'string') return `字符串(${v.length})`
    return typeof v
  }
  const keys = Object.keys(o).slice(0, 24)
  if (depth >= 1) return `对象{${keys.join(', ')}}`
  return `{\n${keys.map((k) => `${pad}  ${k}: ${describeShape(o[k], depth + 1)}`).join('\n')}\n${pad}}`
}

/* ------------------------------ 凭据嗅探 ------------------------------ */

const PROVIDER_KEYS = ['provider', 'providerId', 'provider_id', 'site', 'service', 'platform', 'channel', 'vendor', 'host', 'domain', 'slug']
const SECRET_KEYS = ['cookie', 'cookies', 'secret', 'token', 'access_token', 'accessToken', 'apiKey', 'api_key', 'apikey', 'key', 'credential', 'credentials', 'password', 'value', 'content']
const NAME_KEYS = ['nickname', 'name', 'label', 'title', 'account', 'email', 'username', 'login', 'note']

function pickStr(o: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = o[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

function sniffKind(key: string, value: string): VaultKind {
  if (/cookie/i.test(key)) return 'cookie'
  if (/json/i.test(key) || /^[{[]/.test(value)) return 'json'
  if (/token|key|password|secret|credential/i.test(key)) return 'apiKey'
  return 'cookie'
}

/** 备份里的账号表常自带额度字段：优先按常见名取，再按关键词扫。只认非负数字，不猜。 */
const AMOUNT_KEYS = [
  'balance',
  'available_points',
  'points_balance',
  'current_points_balance',
  'total_points',
  'available_credits',
  'package_credit_remain',
  'credits_amount',
  'total_credits',
  'points',
  'credits',
  'remaining',
  'remain',
  'quota',
]

function numOf(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim())) return Number(v.trim())
  return null
}

export function amountOf(o: Record<string, unknown>, depth = 0): number | null {
  const lower = new Map<string, unknown>()
  for (const [k, v] of Object.entries(o)) lower.set(k.toLowerCase(), v)
  for (const k of AMOUNT_KEYS) {
    const hit = numOf(lower.get(k))
    if (hit != null) return hit
  }
  // 关键词兜底：point / credit / balance / quota / remain，排除已用掉、上限这类字段
  for (const [k, v] of lower) {
    if (!/(point|credit|balance|quota|remain)/i.test(k)) continue
    if (/(used|spent|consum|limit|max|total_used|expire)/i.test(k)) continue
    const hit = numOf(v)
    if (hit != null) return hit
  }
  if (depth >= 2) return null
  for (const v of lower.values()) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const hit = amountOf(v as Record<string, unknown>, depth + 1)
      if (hit != null) return hit
    }
  }
  return null
}

function recordOf(o: Record<string, unknown>, providerHint = ''): LooseRecord | null {
  // 找凭据字段（取第一个命中的）
  let secret = ''
  let secretKey = ''
  for (const k of SECRET_KEYS) {
    const v = o[k]
    if (typeof v === 'string' && v.trim().length >= 6) {
      secret = v.trim()
      secretKey = k
      break
    }
    // cookie 常常是数组 [{name,value}] 或对象
    if (v && typeof v === 'object') {
      const json = JSON.stringify(v)
      if (json.length > 8) {
        secret = json
        secretKey = k
        break
      }
    }
  }
  if (!secret) return null
  // 渠道名优先取「外层 key」（`qodercn_account_8684a004` 这类），
  // 再退到记录里的 provider 字段 —— 凭据里常有 `host`/`domain`，拿它当渠道名会串味。
  const fromHint = normalizeProviderKey(providerHint)
  const fromField = normalizeProviderKey(pickStr(o, PROVIDER_KEYS))
  const provider = fromHint || fromField || ''
  const nickname = pickStr(o, NAME_KEYS) || providerHint || provider || '未识别账号'
  const out: LooseRecord = {
    provider,
    nickname,
    kind: sniffKind(secretKey, secret),
    secret: normalizeCredSecret(secret),
  }
  const amount = amountOf(o)
  if (amount != null) out.balance = amount
  if (providerHint && (isAnonKey(providerHint) || isAnonKey(provider))) out.kind = 'anonymous'
  if (out.kind !== 'anonymous') {
    // 把整条记录当凭据再归一一次：`{secret:"drt-…"}` → `{secret, refreshToken}`，
    // 这样本机签到适配器拿到的是 token/refreshToken，而不是一个它不认识的 secret。
    const canon = credFor(JSON.stringify(o))
    if (Object.keys(canon).length) out.secret = JSON.stringify(canon)
    if (out.secret.trim().startsWith('{')) out.kind = 'json'
  }
  const created = Number(o.createdAt ?? o.created_at)
  if (Number.isFinite(created) && created > 0) out.createdAt = created
  const note = pickStr(o, ['note', 'desc', 'description'])
  if (note) out.note = note.slice(0, 200)
  return out
}

const SKIP_KEYS = new Set([
  'meta', 'settings', 'config', 'configs', 'prefs', 'preferences', 'version', 'v', 'schema', 'app', 'name', 'title',
  'exportedAt', 'exported_at', 'createdAt', 'created_at', 'updatedAt', 'updated_at', 'stats', 'usage', 'summary',
  'kind', 'type', 'enc', 'kdf', 'iter', 'salt', 'iv', 'tag', 'note', 'description', 'desc', 'tags', 'labels',
])

/** 从任意 JSON 里挖出「一条条账号」。 */
export function extractRecords(root: unknown): LooseRecord[] {
  const out: LooseRecord[] = []
  const seen = new Set<string>()
  const push = (r: LooseRecord | null) => {
    if (!r) return
    const key = `${r.provider}\u0000${r.secret}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(r)
  }

  const walkList = (list: unknown[]) => {
    for (const it of list) {
      const o = asObj(it)
      if (o) push(recordOf(o))
      else if (Array.isArray(it)) walkList(it)
    }
  }

  const visit = (node: unknown, depth: number) => {
    if (depth > 6) return
    if (Array.isArray(node)) {
      walkList(node)
      return
    }
    const o = asObj(node)
    if (!o) return
    // 自身就是一条记录（必须真有凭据字段才算）
    push(recordOf(o))
    for (const [k, v] of Object.entries(o)) {
      if (isJunkKey(k) || SKIP_KEYS.has(k)) continue
      if (Array.isArray(v)) {
        if (v.length) walkList(v)
        continue
      }
      const child = asObj(v)
      if (child) {
        // 形如 providers: { trae: { cookie } } —— 先按「以 key 为渠道名的一条记录」试
        const rec = recordOf(child, k)
        if (rec) push(rec)
        else visit(child, depth + 1)
        continue
      }
      if (typeof v !== 'string') continue
      const t = v.trim()
      // 值是「一整段 JSON 字符串」：继续往里挖
      // （电脑端常把老数据整体塞在一个 `imported` 字段里，不挖就会把 6 万字符当成一条凭据）
      if (t.length >= 2 && (t[0] === '{' || t[0] === '[')) {
        let inner: unknown = null
        try {
          inner = JSON.parse(t)
        } catch {
          inner = null
        }
        if (inner && typeof inner === 'object') {
          // 先看它自己是不是「一条凭据」（`qodercn_account_xxx: "{...}"` 就是这种），
          // 不是才往下挖（`imported: "{一堆账号}"` 属于这种）
          const asCred = asObj(inner)
          const rec = asCred ? recordOf(asCred, k) : null
          if (rec) {
            push(rec)
            continue
          }
          visit(inner, depth + 1)
          continue
        }
      }
      // 形如 providers: { trae: "整段 cookie" } —— 够长才当凭据
      if (t.length >= 16) {
        push({
          provider: normalizeProviderKey(k),
          nickname: k,
          kind: isAnonKey(k) ? 'anonymous' : sniffKind(k, t),
          secret: normalizeCredSecret(t),
        })
      }
    }
  }

  visit(root, 0)
  return out
}

/* ------------------------------ 主入口 ------------------------------ */

function envelopeOf(o: Record<string, unknown>): BackupEnvelope | null {
  const salt = o.salt
  const iv = o.iv
  const data = o.data
  if (typeof salt !== 'string' || typeof iv !== 'string' || typeof data !== 'string') return null
  if (!salt || !iv || !data) return null
  return {
    v: 1,
    kind: 'aicenter-backup',
    enc: 'AES-GCM',
    kdf: 'PBKDF2-SHA256',
    iter: Number(o.iter ?? o.iterations ?? 210000) || 210000,
    salt,
    iv,
    data,
  }
}

function findBase64Field(o: Record<string, unknown>, depth = 0): string | null {
  if (depth > 2) return null
  for (const v of Object.values(o)) {
    if (typeof v === 'string') {
      const t = v.trim()
      if (t.length >= 32 && /^[A-Za-z0-9+/=_-]+$/.test(t)) return t
      continue
    }
    const child = asObj(v)
    if (child) {
      const hit = findBase64Field(child, depth + 1)
      if (hit) return hit
    }
  }
  return null
}

/** 只看结构，不解密。 */
export async function analyzeBackup(text: string, depth = 0): Promise<Analysis> {
  const raw = text.replace(/^\uFEFF/, '').trim()
  if (!raw) return { kind: 'bad', msg: '内容是空的' }

  let parsed: unknown
  let parsedOk = true
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsedOk = false
  }

  if (parsedOk) {
    // JSON 字符串里又套一层 JSON
    if (typeof parsed === 'string') {
      if (depth < 2) return analyzeBackup(parsed, depth + 1)
      return { kind: 'bad', msg: '这是一段文本，里面没有账号数据' }
    }
    if (Array.isArray(parsed)) {
      const records = extractRecords(parsed)
      if (records.length) return { kind: 'loose', label: `账号数组（${records.length} 条）`, records }
      return { kind: 'bad', msg: '数组里没有找到凭据字段', diag: describeShape(parsed) }
    }
    const o = asObj(parsed)
    if (!o) return { kind: 'bad', msg: '内容格式认不出来', diag: describeShape(parsed) }

    if (o.kind === 'aicenter-backup') {
      if (Array.isArray(o.vault) || Array.isArray(o.apikeys)) {
        return { kind: 'full', payload: o as unknown as BackupPayload }
      }
      const env = envelopeOf(o)
      if (env) return { kind: 'enc', envelope: env, label: 'AI聚合中心 加密备份' }
    }
    if (o.kind === 'jethub-vault-payload' && Array.isArray(o.items)) {
      return { kind: 'legacy-plain', count: o.items.length }
    }
    if (o.kind === 'jethub-vault') return { kind: 'legacy-enc' }

    // 通用加密信封（电脑端 JetHub 常见形态）
    const env = envelopeOf(o)
    if (env) {
      const label = typeof o.kind === 'string' ? `加密备份（${o.kind}）` : '加密备份'
      return { kind: 'enc', envelope: env, label }
    }

    // 有的导出把内容整段塞进某个字段（payload / blob / cipher …）
    const inner58 = findBase64Field(o)
    if (inner58 && depth < 3) {
      const inner = await analyzeBackup(inner58, depth + 1)
      if (inner.kind !== 'bad') return inner
    }

    // 通用账号结构
    const records = extractRecords(o)
    if (records.length) {
      const label =
        typeof o.kind === 'string' ? `电脑端备份（${o.kind}）· ${records.length} 条` : `账号数据 · ${records.length} 条`
      return { kind: 'loose', label, records }
    }
    return { kind: 'bad', msg: '文件是 JSON，但没找到任何账号凭据', diag: describeShape(parsed) }
  }

  // 不是 JSON：可能是 base64（gzip 或加密二进制）
  const bytes = b64decodeAny(raw)
  if (bytes && bytes.length > 16) {
    const unzipped = await maybeGunzip(bytes)
    if (unzipped) {
      const inner = await analyzeBackup(unzipped, depth + 1)
      if (inner.kind !== 'bad') return inner
    }
    if (looksEncrypted(bytes)) {
      return {
        kind: 'bad',
        msg: `这是一段加密二进制（${bytes.length} 字节 base64），没有口令与加密参数就没法在手机上解开。请在电脑端 JetHub 里重新导出「JSON / 明文」格式，或导出时把口令一并记下来后选「加密备份」入口导入。`,
        diag: `base64 解码后 ${bytes.length} 字节，前 8 字节 ${Array.from(bytes.slice(0, 8))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join(' ')}（不是 gzip / zip）`,
      }
    }
    const asText = new TextDecoder().decode(bytes)
    if (/^\s*[{[]/.test(asText)) return analyzeBackup(asText, depth + 1)
  }

  return {
    kind: 'bad',
    msg: '既不是 JSON，也不是能识别的备份（可能是加密文件或压缩包）',
    diag: `开头 40 个字符：${raw.slice(0, 40)}…（共 ${raw.length} 字符）`,
  }
}
/* ------------------------------ 按分析结果恢复 ------------------------------ */

export interface AnyRestoreSummary {
  source: string
  /** replace 模式是否会连带替换第三方 Key 与设置（整机备份为 true，仅账号列表的备份为 false）。 */
  full?: boolean
  vaultAdded: number
  vaultSkipped: number
  keysAdded: number
  keysSkipped: number
  prefsRestored: number
  prefsRemoved: number
  snapshots: number
  draftsAdded?: number
  credsAdded?: number
  prefsPreserved?: number
  prefsIncludedKeys?: string[]
  unexportedKeys?: string[]
}

function recordsOfDecoded(decoded: unknown): LooseRecord[] {
  const o = asObj(decoded)
  return extractRecords(o ?? decoded)
}

/** 把任意分析结果真正写回本机（merge / replace）。 */
export async function restoreAnalysis(
  analysis: Analysis,
  passphrase: string,
  mode: 'merge' | 'replace' | 'preview-merge' | 'preview-replace',
  rawText = '',
  dry = false,
): Promise<AnyRestoreSummary> {
  const { decryptBackup, restoreBackup, restoreLegacyVault } = await import('./backup')
  const real: 'merge' | 'replace' = mode.startsWith('preview-')
    ? ((mode === 'preview-replace' ? 'replace' : 'merge') as 'merge' | 'replace')
    : (mode as 'merge' | 'replace')
  const { importVaultItems } = await import('./vault')

  const empty = { keysAdded: 0, keysSkipped: 0, prefsRestored: 0, prefsRemoved: 0, snapshots: 0, draftsAdded: 0, credsAdded: 0, prefsPreserved: 0 }
  if (analysis.kind === 'bad') throw new Error(analysis.msg)

  if (analysis.kind === 'full') {
    const r = await restoreBackup(analysis.payload, real, dry)
    return { full: true, source: 'AI聚合中心 整机备份', ...r }
  }

  if (analysis.kind === 'enc') {
    const decoded = await decryptBackup(analysis.envelope, passphrase)
    const o = asObj(decoded)
    if (o && o.kind === 'aicenter-backup' && (Array.isArray(o.vault) || Array.isArray(o.apikeys))) {
      const r = await restoreBackup(o as unknown as BackupPayload, real, dry)
      return { full: true, source: analysis.label, ...r }
    }
    const records = recordsOfDecoded(decoded)
    if (!records.length) throw new Error('解开后没找到账号凭据，看看是不是别的备份类型')
    const r = await importVaultItems(records, real, dry)
    return {
      full: false,
      source: `${analysis.label}（解开后 ${records.length} 条）`,
      vaultAdded: r.added,
      vaultSkipped: r.skipped,
      ...empty,
      snapshots: r.snapshots ?? 0,
      draftsAdded: r.draftsAdded ?? 0,
      credsAdded: r.credsAdded ?? 0,
    }
  }

  if (analysis.kind === 'legacy-plain' || analysis.kind === 'legacy-enc') {
    const r = await restoreLegacyVault(rawText, analysis.kind === 'legacy-enc' ? passphrase : '', real, dry)
    return { full: false, source: '旧版保险箱', vaultAdded: r.added, vaultSkipped: r.skipped, ...empty, snapshots: r.snapshots ?? 0, draftsAdded: r.draftsAdded ?? 0, credsAdded: r.credsAdded ?? 0 }
  }

  const r = await importVaultItems(analysis.records, real, dry)
  return { full: false, source: analysis.label, vaultAdded: r.added, vaultSkipped: r.skipped, ...empty, snapshots: r.snapshots ?? 0, draftsAdded: r.draftsAdded ?? 0, credsAdded: r.credsAdded ?? 0 }
}
