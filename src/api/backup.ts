/**
 * 整机备份 / 恢复（纯单机版）。
 *
 * 以前的「备份与恢复」页还留着连电脑 Hub 的导出/导入，单机模式下点下去必然
 * 失败且没有任何提示；本机保险箱那半截又把文件往 `Directory.Documents` 写，
 * Android 11+ 的 WebView 里那一步直接抛错，退化成浏览器 blob 下载，手机上等于
 * 什么都没发生。这里重做成一份**真能落地、真能还原**的备份：
 *
 *  - 导出内容：账号池（含凭据、积分、签到记录）+ 第三方 Key + OFM/网关等本机设置
 *  - 可选口令加密：PBKDF2-SHA256 21 万次 + AES-GCM-256，整份信封加密，换机可解
 *  - 文件写到系统「下载/AICenter」目录（原生 BackupFile 插件，无需存储权限）
 *  - 导入：自动识别新整机备份 / 旧版保险箱文件，支持「合并」与「覆盖还原」
 */
import { Preferences } from '@capacitor/preferences'
import { reloadUsageLedger, validateUsageLedgerJson } from './usage-ledger'
import { loadVault, vaultItems, importVaultItems, importVault, type VaultItem } from './vault'
import { apiKeyEntries, loadApiKeys, importApiKeys, type ApiKeyEntry } from './apikeys'

export type BackupMode = 'merge' | 'replace'

export interface BackupPayload {
  v: 1
  kind: 'aicenter-backup'
  app: string
  exportedAt: string
  vault: Array<Omit<VaultItem, 'pushError'>>
  apikeys: ApiKeyEntry[]
  prefs: Record<string, string>
  /** 导出时读取失败而未能写进备份的设置键：覆盖还原时保留本机原值，绝不按缺失删除。 */
  prefsUnexported?: string[]
}

export interface BackupEnvelope {
  v: 1
  kind: 'aicenter-backup'
  enc: 'AES-GCM'
  kdf: 'PBKDF2-SHA256'
  iter: number
  salt: string
  iv: string
  data: string
}

/** 随备份走的本机设置（都是能在另一台手机上直接生效的 JSON 字符串）。 */
export const BACKUP_PREF_KEYS = [
  'aicenter.ofm',
  'aicenter.ofm.panel',
  'aicenter.ofm.pick',
  'aicenter.ofm.eac',
  'aicenter.provider.enabled',
  'aicenter.channels',
  'aicenter.ofm.usage',
  'aicenter.usage.ledger',
  'aicenter.chat.v1',
] as const

/** 设置键的中文名：覆盖预览中如实列出将被替换/移除的具体项。 */
export const BACKUP_PREF_LABELS: Record<string, string> = {
  'aicenter.ofm': 'OFM 免费模型配置',
  'aicenter.ofm.panel': 'OFM 面板配置',
  'aicenter.ofm.pick': 'OFM 选模配置',
  'aicenter.ofm.eac': 'EAC 相关配置',
  'aicenter.provider.enabled': '渠道开关状态',
  'aicenter.channels': '本机网关渠道配置',
  'aicenter.ofm.usage': 'OFM 用量记录',
  'aicenter.usage.ledger': '用量账本',
  'aicenter.chat.v1': '本机对话记录',
}

/** 写入/预览前严格校验备份内的账本与对话结构：含 '[null]' 等无效行直接拒绝并报行数。 */
export function validateBackupPrefPayload(prefs: Record<string, string>): void {
  const ledger = prefs['aicenter.usage.ledger']
  if (typeof ledger === 'string' && ledger.trim()) {
    const chk = validateUsageLedgerJson(ledger)
    if (!chk.ok) throw new Error(`备份中的用量账本格式损坏（含 ${chk.invalid} 行无效记录，非带时间戳的账本对象），已拒绝恢复以保护本机原账本`)
  }
  const chat = prefs['aicenter.chat.v1']
  if (typeof chat === 'string' && chat.trim()) {
    let arr: unknown
    try { arr = JSON.parse(chat) } catch { throw new Error('备份中的本机对话记录不是合法 JSON，已拒绝恢复以保护原记录') }
    if (!Array.isArray(arr) || arr.some((x) => !x || typeof x !== 'object' || Array.isArray(x))) {
      const bad = Array.isArray(arr) ? arr.filter((x) => !x || typeof x !== 'object' || Array.isArray(x)).length : 1
      throw new Error(`备份中的本机对话记录含 ${bad} 行无效记录，已拒绝恢复以保护原记录`)
    }
  }
}

const ITERATIONS = 210_000

function b64encode(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i])
  return btoa(s)
}

function b64decode(str: string): Uint8Array {
  const bin = atob(str)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function toAB(u: Uint8Array): ArrayBuffer {
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer
}

async function deriveKey(pass: string, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    'raw',
    toAB(new TextEncoder().encode(pass)),
    'PBKDF2',
    false,
    ['deriveKey'],
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: toAB(salt), iterations: ITERATIONS, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/** 收集当前手机上的全部可迁移数据。 */
export async function buildBackupPayload(): Promise<BackupPayload> {
  await loadVault()
  await loadApiKeys()
  const prefs: Record<string, string> = {}
  const prefsUnexported: string[] = []
  for (const key of BACKUP_PREF_KEYS) {
    try {
      const { value } = await Preferences.get({ key })
      if (value) prefs[key] = value
    } catch {
      // 读取失败的设置明确记入未导出清单，覆盖还原时保留本机原值而不是当缺失删掉
      prefsUnexported.push(key)
    }
  }
  return {
    v: 1,
    kind: 'aicenter-backup',
    app: 'AI聚合中心',
    exportedAt: new Date().toISOString(),
    vault: vaultItems.value.map(({ pushError: _drop, ...rest }) => rest),
    apikeys: apiKeyEntries.value.map((e) => ({ ...e })),
    prefs,
    prefsUnexported,
  }
}

/**
 * 导出完整备份（含 Cookie / API Key）：强制口令加密，绝不产出未加密的完整凭据备份。
 * 若只需不含凭据的明文清单，请用 `exportSummaryBackup()`。
 */
export async function exportBackup(passphrase = ''): Promise<string> {
  if (!passphrase || passphrase.length < 8) {
    throw new Error('完整备份包含明文 Cookie 与密钥，必须设置至少 8 位口令加密导出（不允许导出未加密完整备份）')
  }
  const payload = await buildBackupPayload()
  const plain = JSON.stringify(payload)
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveKey(passphrase, salt)
  const buf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toAB(iv) },
    key,
    toAB(new TextEncoder().encode(plain)),
  )
  const env: BackupEnvelope = {
    v: 1,
    kind: 'aicenter-backup',
    enc: 'AES-GCM',
    kdf: 'PBKDF2-SHA256',
    iter: ITERATIONS,
    salt: b64encode(salt),
    iv: b64encode(iv),
    data: b64encode(new Uint8Array(buf)),
  }
  return JSON.stringify(env, null, 2)
}

export type ParsedBackup =
  | { type: 'envelope'; envelope: BackupEnvelope }
  | { type: 'payload'; payload: BackupPayload }
  | { type: 'legacy-vault-envelope' }
  | { type: 'legacy-vault-plain'; count: number }

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

/** 粗识别文件类型，不做解密。 */
export function parseBackup(text: string): ParsedBackup {
  let parsed: unknown
  try {
    parsed = JSON.parse(text.trim())
  } catch {
    throw new Error('这不是备份文件：不是合法的 JSON，确认有没有复制完整')
  }
  const o = asObj(parsed)
  if (!o) throw new Error('这不是备份文件：内容格式不对')
  if (o.kind === 'aicenter-backup') {
    if (typeof o.data === 'string' && typeof o.salt === 'string' && typeof o.iv === 'string') {
      return { type: 'envelope', envelope: parsed as BackupEnvelope }
    }
    if (Array.isArray(o.vault) || Array.isArray(o.apikeys)) {
      return { type: 'payload', payload: normalizePayload(o) }
    }
  }
  if (o.kind === 'jethub-vault' && typeof o.data === 'string') return { type: 'legacy-vault-envelope' }
  if (o.kind === 'jethub-vault-payload' && Array.isArray(o.items)) {
    return { type: 'legacy-vault-plain', count: o.items.length }
  }
  throw new Error('这不是「AI聚合中心」导出的备份文件')
}

function normalizePayload(o: Record<string, unknown>): BackupPayload {
  return {
    v: 1,
    kind: 'aicenter-backup',
    app: String(o.app ?? 'AI聚合中心'),
    exportedAt: String(o.exportedAt ?? ''),
    vault: Array.isArray(o.vault) ? (o.vault as BackupPayload['vault']) : [],
    apikeys: Array.isArray(o.apikeys) ? (o.apikeys as ApiKeyEntry[]) : [],
    prefs: asObj(o.prefs) ? (o.prefs as Record<string, string>) : {},
    prefsUnexported: Array.isArray(o.prefsUnexported) ? o.prefsUnexported.filter((x): x is string => typeof x === 'string') : undefined,
  }
}

/** 解开加密信封，返回里面的原始 JSON（可能是本 App 的整机备份，也可能是电脑端的结构）。 */
export async function decryptBackup(envelope: BackupEnvelope, passphrase: string): Promise<unknown> {
  if (!passphrase) throw new Error('这份备份已加密，请先输入备份口令')
  let plain: string
  try {
    const iterations = Number(envelope.iter) || ITERATIONS
    const base = await crypto.subtle.importKey(
      'raw',
      toAB(new TextEncoder().encode(passphrase)),
      'PBKDF2',
      false,
      ['deriveKey'],
    )
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: toAB(b64decode(envelope.salt)), iterations, hash: 'SHA-256' },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt'],
    )
    const buf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toAB(b64decode(envelope.iv)) },
      key,
      toAB(b64decode(envelope.data)),
    )
    plain = new TextDecoder().decode(buf)
  } catch {
    throw new Error('口令不对，或者文件损坏了，解不开这份备份')
  }
  let decoded: unknown
  try {
    decoded = JSON.parse(plain)
  } catch {
    throw new Error('解开了，但里面不是 JSON（文件可能不完整）')
  }
  if (!asObj(decoded) && !Array.isArray(decoded)) throw new Error('备份内容不完整')
  return decoded
}

export interface RestoreSummary {
  vaultAdded: number
  vaultSkipped: number
  keysAdded: number
  keysSkipped: number
  prefsRestored: number
  /** replace 模式下被清掉的配置项数量。 */
  prefsRemoved: number
  /** 带「备份快照余额」的新条目数（只展示，不进实时合计）。 */
  snapshots: number
  draftsAdded?: number
  credsAdded?: number
  /** 导出时未读到的设置，覆盖时保留本机原值的数量。 */
  prefsPreserved?: number
  prefsIncludedKeys?: string[]
  unexportedKeys?: string[]
}

/** 生成不含任何凭据/Key 值的脱敏清单摘要（明文 JSON，仅用于核对账号清单，不能用来恢复凭据）。 */
export function exportSummaryBackup(): string {
  const summary = {
    kind: 'aicenter-summary-only',
    app: 'AI聚合中心',
    note: '脱敏清单摘要：不含 Cookie、API Key 与账号密钥，仅用于人工核对，不能恢复登录',
    exportedAt: new Date().toISOString(),
    accountCount: vaultItems.value.length,
    accounts: vaultItems.value.map((x) => ({ provider: x.provider, nickname: x.nickname, kind: x.kind, enabled: x.enabled !== false, hasCredential: !!x.secret.trim() })),
    apiKeyCount: apiKeyEntries.value.length,
    apiKeys: apiKeyEntries.value.map((e) => ({ name: e.name || '未命名', baseUrl: e.baseUrl || '', hasKey: !!String(e.apiKey ?? '').trim() })),
  }
  return JSON.stringify(summary, null, 2)
}

/** 把备份写回本机。 */
export async function restoreBackup(
  payload: BackupPayload,
  mode: BackupMode,
  dry = false,
): Promise<RestoreSummary> {
  if (!payload || !Array.isArray(payload.vault) || !Array.isArray(payload.apikeys) || !payload.prefs || typeof payload.prefs !== 'object' || Array.isArray(payload.prefs))
    throw new Error('备份结构不完整')
  // 写入前先严格验证账本/对话结构（预览 dry 也跑同一校验），杜绝 '[null]' 清账本
  validateBackupPrefPayload(payload.prefs)
  const unexported = new Set((Array.isArray(payload.prefsUnexported) ? payload.prefsUnexported : []).filter((k): k is string => typeof k === 'string'))
  if (mode === 'replace') {
    // 覆盖前先 dry 预检有效条目：只有渠道名的残缺记录或空备份计为 0 有效新增。
    // 预览返回 0 供页面层拦截提示；即便被直接调用实写，也绝不执行覆盖清空，本机原数据一根毫毛不动。
    const preV = await importVaultItems(payload.vault, 'replace', true)
    const preK = await importApiKeys(payload.apikeys, 'replace', true)
    if (preV.added === 0 && preK.added === 0) {
      return {
        vaultAdded: 0,
        vaultSkipped: payload.vault.length,
        keysAdded: 0,
        keysSkipped: payload.apikeys.length,
        prefsRestored: 0,
        prefsRemoved: 0,
        snapshots: 0,
        draftsAdded: 0,
        credsAdded: 0,
        prefsPreserved: BACKUP_PREF_KEYS.length,
        prefsIncludedKeys: Object.keys(payload.prefs),
        unexportedKeys: [...unexported],
      }
    }
  }
  const v = await importVaultItems(payload.vault, mode, dry)
  const k = await importApiKeys(payload.apikeys, mode, dry)
  let prefsRestored = 0
  let prefsRemoved = 0
  let prefsPreserved = 0
  for (const key of BACKUP_PREF_KEYS) {
    if (unexported.has(key)) { prefsPreserved += 1; continue }
    const val = payload.prefs[key]
    if (val != null && typeof val !== 'string') throw new Error('配置项格式异常')
    const cur = (await Preferences.get({ key })).value
    if (mode === 'merge' && cur) continue
    if (val) {
      if (!dry) await Preferences.set({ key, value: val })
      prefsRestored += 1
    } else if (mode === 'replace' && cur != null) {
      if (!dry) await Preferences.remove({ key })
      prefsRemoved += 1
    }
  }
  if (!dry) {
    // Preferences 刚被直接写过，强制让用量账本内存缓存重新读盘，防止后续追加用旧内存覆盖恢复的账本
    await reloadUsageLedger()
  }
  return {
    vaultAdded: v.added,
    vaultSkipped: v.skipped,
    keysAdded: k.added,
    keysSkipped: k.skipped,
    prefsRestored,
    prefsRemoved,
    snapshots: v.snapshots ?? 0,
    draftsAdded: v.draftsAdded ?? 0,
    credsAdded: v.credsAdded ?? 0,
    prefsPreserved,
    prefsIncludedKeys: Object.keys(payload.prefs),
    unexportedKeys: [...unexported],
  }
}

/** 旧版「本机保险箱」文件（jethub-vault*）也能继续导入，只还原账号池。 */
export async function restoreLegacyVault(text: string, passphrase: string, mode: BackupMode, dry = false) {
  return importVault(text, passphrase, mode, dry)
}

export function backupFileName(encrypted: boolean): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
  return `aicenter-backup-${stamp}${encrypted ? '-enc' : ''}.json`
}

export function summarizePayload(p: BackupPayload) {
  return {
    vault: p.vault?.length ?? 0,
    apikeys: p.apikeys?.length ?? 0,
    prefs: Object.keys(p.prefs ?? {}).length,
    exportedAt: p.exportedAt,
  }
}