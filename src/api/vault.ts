// AI-Center Loomy receipt v1
/**
 * 本机保险箱：**不连 Hub 也能先把账号存下来**的那一层。
 *
 * ## 为什么要有它
 *
 * 上游 Jet Hub 的账号池长在电脑上（凭据、签到、刷新全由宿主的 Node 进程跑）。
 * 手机端如果只做「Hub 的遥控器」，没连 Hub 时就是一块空屏 —— 于是「先登录、
 * 回头再把地址补上」这条最自然的顺序根本走不通。
 *
 * 保险箱把「收凭据」这件事搬到手机上：粘进来的 Cookie / API Key 先用**本机随机
 * 密钥加密**落到 App 私有存储（`Preferences`），等连上 Hub 再一键推过去。
 *
 * ## 能收什么、不能收什么（别骗自己）
 *
 * | 渠道类型 | 手机上能存 | 原因 |
 * |---|---|---|
 * | 粘贴凭据（10 家：魔搭/七牛/百智/OpenCode/MonkeyCode×2/Today×2/豆包…） | ✅ 完整凭据 | 本来就不用浏览器 |
 * | 浏览器授权（20+ 家） | ⚠️ 只能存一条**待办草稿** | 抓登录态靠 Hub 那台电脑的浏览器/CDP，手机拿不到 |
 * | 短信验证码（Loomy/AutoClaw） | ⚠️ 只能存待办草稿 | 同上：令牌在宿主侧换取 |
 *
 * 草稿（`kind: 'draft'`）没有 `secret`，推不动；它的作用是把「我有哪些号、还差
 * 哪几个要授权」记在手机上，连上 Hub 后点一下就跳去授权页。
 *
 * ## 加密边界（如实说明）
 *
 * 静态加密用 **AES-GCM-256**，密钥是首次启动时 `crypto.getRandomValues` 生成的
 * 32 字节，和密文一起放在 `Preferences` 里（`vault.key`）。
 * 它能挡住：应用私有目录被别的 App 读、备份文件被随手拷走、截图外传。
 * 它**挡不住**：设备已 root 且有人能读你 App 的 SharedPreferences。
 * 想要更强，就在导出时设口令（`exportVault(passphrase)` 走 PBKDF2 派生）。
 *
 * ## 换机 / 密钥丢失（重要）
 *
 * 原生密钥在 AndroidKeyStore 里，**不可导出、也不会被系统备份带走**；所以
 * 「应用数据被系统备份还原到新设备」时，密文在、密钥不在，`enc:v1:` 一律解不开 ——
 * 这是 Keystore 的设计，不是 bug。应对分两层：
 *  1. **别让系统备份带走密文**：`res/xml/backup_rules.xml` 与 `data_extraction_rules.xml`
 *     把存凭据的 SharedPreferences 排除在云备份/换机迁移之外，避免「一堆解不开的残骸」。
 *  2. **解不开时给明确出路**：解密失败的条目保留结构并标 `broken`，界面明确提示
 *     「密钥已随旧设备丢失」，提供「重新登录/重新粘贴」与「删掉这条」，绝不静默丢弃。
 * 真正的搬家请用 `exportVault(口令)` 导出的文件（口令派生密钥，跨设备可解）。
 */
import { Preferences } from '@capacitor/preferences'
import { shallowRef } from 'vue'
import { VaultNative } from './native-secret'
import { ApiError, hasHubConfig, rpc } from './client'
import { createAccount } from './login'
import { providerName } from './providers'
import {
  hasBalanceProbe,
  isCheckinProvider,
  probeLocalBalance,
  runLocalCheckin,
  type CheckinOutcome,
} from './checkin/adapters'
import { credFor, isJunkKey, normalizeCredSecret, normalizeProviderKey } from './provider-alias'

const KEY_ITEMS = 'vault.items'
const KEY_KEY = 'vault.key'
/** 导入修数据的一次性标记（v2：渠道名归一 + 凭据字段归一）。 */
const KEY_MIGRATED = 'vault.migrated'

/** 凭据类型：`draft` 是没凭据的待办。 */
export type VaultKind = 'cookie' | 'apiKey' | 'json' | 'anonymous' | 'draft'

export interface VaultItem {
  id: string
  provider: string
  nickname: string
  /** 账号池里的启用开关（停用的账号不参与签到/选择）。 */
  enabled?: boolean
  kind: VaultKind
  /** 明文凭据；`draft` 为空串。只在内存里出现，落盘前加密。 */
  secret: string
  createdAt: number
  /** 导入草稿的原始来源 ID：原 ID 撞库内非草稿而换新 ID 后，用于下次合并同一草稿仍能判重。 */
  originId?: string
  /** 推送成功的时间；有值表示 Hub 里已经有这张卡了。 */
  pushedAt?: number
  /** 上次推送失败的原因（下次推送前清掉）。 */
  pushError?: string
  note?: string
  /** 最近一次本机签到的结果（只给「本机签到能跑」的渠道用）。 */
  lastCheckin?: CheckinLog
  /** 本机签到流水，最多留 60 条。 */
  checkinHistory?: CheckinLog[]
  /** 积分池（按到期时间分批；消费时先用临期的）。 */
  creditBatches?: CreditBatch[]
  /** 上游余额快照（「刷新积分」读到的）。 */
  balance?: BalanceSnapshot
  /** 已确认的积分扣减流水（对账页「账号扣减流水」）。 */
  debits?: VaultDebit[]
  /** 凭据解不开（换机后 Keystore 密钥丢失 / 密钥被清）：需要重新登录或重新粘贴。 */
  broken?: boolean
  /** 解不开的原因（给人看的）。 */
  brokenReason?: string
}

/** 上游余额快照：只读接口读回来的真实剩余量，和本机记账（creditBatches）是两件事。 */
export interface BalanceSnapshot {
  parts?: import('./loomy-points').LoomyParts
  loomyChecked?: boolean
  at: number
  /** 读到的剩余量；null = 接口通了但没给可识别的字段。 */
  amount: number | null
  /** 口径：credit = 积分，token = Token 额度。两种永远分开统计，不相加。 */
  unit?: 'credit' | 'token'
  /** ok = 刚查到的上游实时余额；imported = 备份文件里带过来的旧数；unknown/fail = 没读到 */
  status: 'ok' | 'imported' | 'unknown' | 'fail'
  message: string
  /** 上游原始返回（截断），出问题时对着看。 */
  raw?: string
  /** 返回体里所有数字字段，用来核对取的是不是用户看到的那个数。 */
  candidates?: Array<{ k: string; v: number }>
}

/** 一笔积分（按到期时间管理：花的时候先用最早到期的）。 */
export interface CreditBatch {
  id: string
  amount: number
  /** 到期时间（毫秒时间戳）；0 = 永不过期。 */
  expireAt: number
  source: string
  createdAt: number
  note?: string
  /** 扣减后的剩余（有值表示已经被花过；`amount` 保留原始入账额）。 */
  remaining?: number
  /** 到期时间的来源：upstream = 渠道自己给的；其余（含缺省）都是本机估算。 */
  expirySource?: 'upstream' | 'estimate'
}

/** 一笔已确认的积分扣减（FEFO 分配到具体批次）。 */
export interface VaultDebit {
  /** `receiptKey`：provider + model + requestId 的唯一键，用来防重复扣。 */
  key: string
  requestId?: string | null
  provider: string
  model: string
  accountId: string
  at: number
  postedAt: number
  amount: number
  method: 'receipt' | 'confirmed'
  parts: Array<{ batchId: string; amount: number; expires: number; createdAt: number }>
}

export interface CheckinLog {
  at: number
  /** `YYYY-MM-DD`（本地时区），用来判「今天签过没」。 */
  day: string
  status: CheckinOutcome['status']
  message: string
  points?: string
}

function todayKey(ts = Date.now()): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

interface StoredItem extends Omit<VaultItem, 'secret'> {
  /**
   * secret 密文。新版是单个令牌字符串：
   * 原生 KeyStore `enc:v1:...` 或 WebCrypto 回退 `web:v1:...`；
   * 旧版是 `{iv,data}` 对象，解密时兼容。
   */
  enc?: string | { iv: string; data: string }
}

interface StoredFile {
  v: 1
  items: StoredItem[]
}

/** 响应式列表：页面直接读它，增删改都会自动刷新。 */
export const vaultItems = shallowRef<VaultItem[]>([])

let deviceKey: CryptoKey | null = null
let loaded = false
let loadingPromise: Promise<void> | null = null
let loadError: Error | null = null

function newId(): string {
  return `lv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function toArrayBuffer(u: Uint8Array): ArrayBuffer {
  const ab = new ArrayBuffer(u.byteLength)
  new Uint8Array(ab).set(u)
  return ab
}

function b64encode(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i])
  return btoa(s)
}

function b64decode(str: string): Uint8Array {
  const raw = atob(str)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i)
  return out
}

/** 取（或首次生成）本机随机密钥，缓存到 `deviceKey`。 */
async function ensureDeviceKey(): Promise<CryptoKey> {
  if (deviceKey) return deviceKey
  const got = await Preferences.get({ key: KEY_KEY })
  let raw: Uint8Array
  if (got.value) {
    raw = b64decode(got.value)
  } else {
    raw = crypto.getRandomValues(new Uint8Array(32))
    await Preferences.set({ key: KEY_KEY, value: b64encode(raw) })
  }
  deviceKey = await crypto.subtle.importKey('raw', toArrayBuffer(raw), 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ])
  return deviceKey
}

const WEB_PREFIX = 'web:v1:'

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

/** 加密成单个令牌：优先 AndroidKeyStore 原生桥，不可用时退回 WebCrypto。 */
async function sealSecret(plain: string): Promise<string> {
  if (VaultNative) {
    try {
      const r = await VaultNative.encrypt({ plain })
      if (r.token) return r.token
    } catch {
      // 原生密钥临时不可用（如 Keystore 被锁）时退回软加密，保证仍能落库。
    }
  }
  const key = await ensureDeviceKey()
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const buf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(new TextEncoder().encode(plain)),
  )
  return WEB_PREFIX + b64encode(concatBytes(iv, new Uint8Array(buf)))
}

async function openWithWeb(all: Uint8Array): Promise<string> {
  const key = await ensureDeviceKey()
  const iv = all.slice(0, 12)
  const data = all.slice(12)
  const buf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(data),
  )
  return new TextDecoder().decode(buf)
}

/** 解密封装：兼容原生 enc:v1、Web 回退 web:v1、旧版 {iv,data} 与历史明文。 */
async function openSecret(enc: string | { iv: string; data: string }): Promise<string> {
  if (typeof enc !== 'string') {
    const key = await ensureDeviceKey()
    const buf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(b64decode(enc.iv)) },
      key,
      toArrayBuffer(b64decode(enc.data)),
    )
    return new TextDecoder().decode(buf)
  }
  if (enc.startsWith('enc:v1:')) {
    if (!VaultNative) throw new Error('原生保险箱在当前环境不可用')
    const r = await VaultNative.decrypt({ token: enc })
    if (!r.ok) throw new Error(r.error || 'decrypt_failed')
    return r.plain
  }
  if (enc.startsWith(WEB_PREFIX)) {
    return openWithWeb(b64decode(enc.slice(WEB_PREFIX.length)))
  }
  // 没有密文前缀：按历史明文直通。
  return enc
}

/** 给「第三方 API 密钥管理」等模块复用同一套加密（原生 enc:v1 / Web 回退 web:v1）。 */
export async function sealText(plain: string): Promise<string> {
  return sealSecret(plain)
}

export async function openText(token: string): Promise<string> {
  return openSecret(token)
}

let persistTail: Promise<void> = Promise.resolve()

async function persist(): Promise<void> {
  // 排进串行队列，执行时再取**当前最新**内存列表加密，防旧快照晚写完把新快照盖掉
  const run = persistTail.then(async () => {
    if (!loaded || loadError) {
      throw loadError ?? new Error('保险箱尚未正常加载，已暂停写入以保护原数据')
    }
    const items: StoredItem[] = []
    for (const item of vaultItems.value) {
      const { secret, ...rest } = item
      items.push(secret ? { ...rest, enc: await sealSecret(secret) } : { ...rest })
    }
    await Preferences.set({ key: KEY_ITEMS, value: JSON.stringify({ v: 1, items } satisfies StoredFile) })
  })
  persistTail = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/**
 * 对账/自动入账后整体回写并落盘（内部接口）。
 * 只有「已经在内存里改好整份列表」的场景才用它，别拿它替代 `updateVaultItem`。
 */
export async function applyVaultItems(next: VaultItem[]): Promise<void> {
  await ensureLoaded()
  balanceEpoch += 1
  vaultItems.value = next
  await persist()
}

/** 数据版本号：恢复/导入/整表替换时递增，在途的旧余额刷新或旧会话签到据此拒绝回写。 */
let balanceEpoch = 0
const latestLoomy = new Map<string, symbol>()

/** 解密失败（换机、密钥被清）时**保留条目结构**、secret 置空并标错误，绝不静默丢失。 */
async function ensureLoaded(): Promise<void> {
  if (loaded && !loadError) return
  if (loadingPromise) return loadingPromise
  loadingPromise = (async () => {
    loadError = null
    try {
      const raw = await Preferences.get({ key: KEY_ITEMS })
      if (!raw.value) {
        vaultItems.value = []
        loaded = true
        return
      }
      let file: StoredFile | null = null
      try {
        file = JSON.parse(raw.value) as StoredFile
      } catch {
        throw new Error('保险箱文件损坏（JSON 解析失败），已停止写入以防覆盖原数据，请先备份导出')
      }
      if (!file || !Array.isArray(file.items)) {
        throw new Error('保险箱文件结构异常，已停止写入以防覆盖原数据')
      }
      const out: VaultItem[] = []
      for (const it of file.items) {
        let secret = ''
        let note = it.note
        let broken = false
        let brokenReason: string | undefined
        if (it.enc) {
          try {
            secret = await openSecret(it.enc)
          } catch {
            broken = true
            brokenReason = '本机密钥已丢失（换设备或系统清了密钥库），这条的凭据解不开'
            note = [note, '⚠️ 需要重新登录或重新粘贴'].filter(Boolean).join(' · ')
          }
        }
        out.push({ ...it, secret, note, broken, brokenReason })
      }
      const migrated = await migrateItems(out)
      vaultItems.value = migrated.items
      loaded = true
      if (migrated.changed) await persist()
    } catch (e) {
      loadError = e instanceof Error ? e : new Error(String(e))
      throw loadError
    } finally {
      loadingPromise = null
    }
  })()
  return loadingPromise
}

/* ------------------------------ 老数据修复 ------------------------------ */

interface LooseRec {
  provider: string
  nickname: string
  kind: VaultKind
  secret: string
}

/** 一条凭据本身是「一大块 JSON 账号表」时（电脑端常整段塞在 imported 里），摊开成一条条。 */
async function expandBlob(secret: string): Promise<LooseRec[]> {
  const raw = secret.trim()
  if (raw.length < 40 || !/^[{[]/.test(raw)) return []
  try {
    const { extractRecords } = await import('./backup-import')
    const recs = extractRecords(JSON.parse(raw))
    return recs.filter((r) => r.provider) as LooseRec[]
  } catch {
    return []
  }
}

interface MigrateResult {
  items: VaultItem[]
  changed: boolean
}

/**
 * 修「已经导进来的老数据」，**不用重新导入**：
 *  - `qodercn_account_8684a004` → `qodercn`（否则渠道卡片永远显示 0 个账号、签到页不显示）
 *  - 凭据字段就手（`secret`/`access_token`/Cookie 数组 → `token`/`refreshToken`/`cookie`）
 *  - 整段 JSON 表摊开成一条条账号；纯标记位（format/version）丢掉
 *  - 同渠道 + 同凭据去重
 */
async function migrateItems(items: VaultItem[]): Promise<MigrateResult> {
  const flag = await Preferences.get({ key: KEY_MIGRATED })
  if (flag.value === '2') return { items, changed: false }
  await Preferences.set({ key: KEY_MIGRATED, value: '2' })

  let changed = false
  const out: VaultItem[] = []
  const seen = new Set<string>()

  for (const it of items) {
    let cur = it
    if (isJunkKey(cur.provider)) {
      changed = true
      continue
    }
    const pid = normalizeProviderKey(cur.provider)
    if (pid && pid !== cur.provider) {
      cur = { ...cur, provider: pid }
      changed = true
    }
    if (!pid) {
      const expanded = await expandBlob(cur.secret)
      if (expanded.length) {
        for (const rec of expanded) {
          const item: VaultItem = {
            id: newId(),
            provider: rec.provider,
            nickname: rec.nickname || providerName(rec.provider),
            enabled: true,
            kind: rec.kind,
            secret: rec.secret,
            createdAt: cur.createdAt || Date.now(),
          }
          const key = item.secret ? `${item.provider}\u0000${item.secret}` : `id:${item.id}`
          if (seen.has(key)) continue
          seen.add(key)
          out.push(item)
        }
        changed = true
        continue
      }
      // 认不出来的单条：留着，标清楚，不静默丢
      cur = {
        ...cur,
        provider: cur.provider || 'unknown',
        note: [cur.note, '渠道名认不出来（已保留，不影响其他账号）'].filter(Boolean).join(' · '),
      }
      changed = true
    }

    const fixed = normalizeCredSecret(cur.secret)
    if (fixed !== cur.secret) {
      cur = {
        ...cur,
        secret: fixed,
        kind: fixed.trim().startsWith('{') && cur.kind !== 'anonymous' ? 'json' : cur.kind,
      }
      changed = true
    }
    if (cur.enabled === undefined) {
      cur = { ...cur, enabled: true }
      changed = true
    }
    if (normalizeProviderKey(cur.provider) === cur.provider && isCheckinProvider(cur.provider) && cur.kind === 'cookie' && fixed.trim().startsWith('{')) {
      cur = { ...cur, kind: 'json' }
      changed = true
    }

    const key = cur.secret ? `${cur.provider}\u0000${cur.secret}` : `id:${cur.id}`
    if (seen.has(key)) {
      changed = true
      continue
    }
    seen.add(key)
    out.push(cur)
  }
  return { items: out, changed }
}

/** 页面 onMounted 时调一次即可（内部幂等）。 */
export async function loadVault(): Promise<VaultItem[]> {
  await ensureLoaded()
  return vaultItems.value
}

/** 解密失败、需要用户重新登录/重新粘贴的条目。 */
export function brokenVaultItems(): VaultItem[] {
  return vaultItems.value.filter((x) => x.broken)
}

/** 给解不开的条目重新填凭据（原地修复，不进新条目）。 */
export async function repairVaultItem(id: string, secret: string, kind?: VaultKind): Promise<void> {
  await ensureLoaded()
  const plain = secret.trim()
  if (!plain) throw new ApiError('凭据是空的', 'empty-secret')
  vaultItems.value = vaultItems.value.map((x) =>
    x.id === id
      ? {
          ...x,
          secret: plain,
          kind: kind ?? (x.kind === 'draft' ? 'cookie' : x.kind),
          broken: false,
          brokenReason: undefined,
          note: (x.note ?? '').replace(/⚠️[^·]*/g, '').replace(/·\s*$/, '').trim() || undefined,
        }
      : x,
  )
  await persist()
}

export function vaultCount(): number {
  return vaultItems.value.length
}

/** 保险箱里能本机签到的条目。 */
export function localCheckinItems(): VaultItem[] {
  return vaultItems.value.filter((x) => canCheckinLocally(x))
}

export function pendingCount(): number {
  return vaultItems.value.filter((x) => x.kind !== 'draft' && !x.pushedAt).length
}

export function vaultFor(provider: string): VaultItem[] {
  return vaultItems.value.filter((x) => x.provider === provider)
}

export interface AddVaultInput {
  provider: string
  nickname?: string
  kind: VaultKind
  secret?: string
  note?: string
}

export async function addVaultItem(input: AddVaultInput): Promise<VaultItem> {
  await ensureLoaded()
  const secret = input.secret ?? ''
  const prov = normalizeProviderKey(input.provider)
  const rawKind = input.kind
  const normKind: VaultKind = secret.trim().startsWith('{') && rawKind !== 'anonymous' ? 'json' : rawKind
  // 与 migrateItems 的重启去重口径保持一致：同渠道+同凭据直接合并更新已有条目，
  // 不再「当场看着两条、冷启动重载悄悄少一条」；空 secret（草稿）不参与内容去重。
  if (secret.trim()) {
    const dup = vaultItems.value.find(
      (x) => normalizeProviderKey(x.provider) === prov && x.secret === secret,
    )
    if (dup) {
      const notes = [dup.note, input.note].filter((n, i, arr) => n && arr.indexOf(n) === i)
      const merged: VaultItem = { ...dup, note: notes.join(' · ') || undefined, kind: normKind }
      vaultItems.value = vaultItems.value.map((x) => (x.id === dup.id ? merged : x))
      await persist()
      return merged
    }
  }
  const item: VaultItem = {
    id: newId(),
    provider: prov,
    nickname: (input.nickname ?? '').trim() || defaultNickname(prov),
    kind: normKind,
    secret,
    createdAt: Date.now(),
    note: input.note,
  }
  vaultItems.value = [item, ...vaultItems.value]
  await persist()
  return item
}

function defaultNickname(provider: string): string {
  const d = new Date()
  const stamp = `${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
  return `${providerName(provider)} · ${stamp}`
}

export async function updateVaultItem(
  id: string,
  patch: Partial<
    Pick<VaultItem, 'nickname' | 'note' | 'secret' | 'kind' | 'creditBatches' | 'enabled' | 'balance'>
  >,
): Promise<void> {
  await ensureLoaded()
  vaultItems.value = vaultItems.value.map((x) => (x.id === id ? { ...x, ...patch } : x))
  await persist()
}

export async function removeVaultItem(id: string): Promise<void> {
  await ensureLoaded()
  vaultItems.value = vaultItems.value.filter((x) => x.id !== id)
  await persist()
}

/* ------------------------------ 本机签到 ------------------------------ */

/** 这条能不能本机签到（凭据是 JSON，且渠道在适配器名单里）。 */
export function canCheckinLocally(item: VaultItem): boolean {
  if (!isCheckinProvider(item.provider)) return false
  if (!item.secret.trim()) return false
  // 早期导出常把 JSON 凭据标成 cookie/apiKey，别因此判死；只看有没有令牌可用。
  if (item.kind === 'draft' || item.kind === 'anonymous') return false
  return true
}

/** 今天是否已经签成功过（成功/已签都算签过）。 */
export function checkedInToday(item: VaultItem): boolean {
  const log = item.lastCheckin
  return !!log && log.day === todayKey() && (log.status === 'success' || log.status === 'already')
}

function parseCred(secret: string): Record<string, string> {
  // 字段名归一交给 provider-alias：电脑端存的是 `secret`/`access_token`/`Cookie` 数组，
  // 适配器只认 `token`/`refreshToken`，不归一就会出现「账号在、签到说缺 token」。
  return credFor(secret)
}

/**
 * 从签到结果里抠出「这次到底得了多少分」。
 * 上游各家字段名不一样（`points` / `extra_credits` / 文案里的「+100 积分」），
 * 这里统一成数字；抠不出来返回 0（表示「上游没返回积分」，不是「0 分」）。
 */
export function pointsFromOutcome(outcome: CheckinOutcome): number {
  // 只认「本次真签到成功」且点数文案能**整串**解析成单个正数。
  // 拒绝「+5 积分，连续7天」（否则 digits 拼出 57）、拒绝「今日已签到，余额 100 积分」（把余额当奖励）。
  if (outcome.status !== 'success') return 0
  const raw = String(outcome.points ?? '').trim()
  const m = /^\+?(\d+(?:\.\d+)?)\s*(?:积分|分|credits?)?$/i.exec(raw)
  if (!m) return 0
  const value = Number(m[1])
  return Number.isFinite(value) && value > 0 ? value : 0
}

/** 某个账号今天实际入池多少分（按批次入账时间算，比文案里的数字可靠）。 */
export function pointsToday(item: VaultItem | undefined): number {
  const day = todayKey()
  if (!item) return 0
  let sum = 0
  for (const b of item.creditBatches ?? []) {
    if (b.amount > 0 && todayKey(b.createdAt) === day) sum += b.amount
  }
  return sum
}

/* ------------------------------ 刷新上游余额 ------------------------------ */

export interface BalanceLine {
  id: string
  provider: string
  nickname: string
  status: BalanceSnapshot['status']
  amount: number | null
  message: string
}

/**
 * 读一批账号的上游剩余积分，结果写进 `item.balance`。
 *
 * 只读，不动积分池、不动签到记录 —— 本机记账是「我领到过多少」，这个是「上游现在还有多少」，
 * 两个数对不上很正常（在别的设备上花掉、或者上游按天清零）。
 */
export async function refreshBalances(
  ids?: string[],
): Promise<{ lines: BalanceLine[]; ok: number; skipped: number }> {
  await ensureLoaded()
  const all = vaultItems.value.filter(
    (x) => (ids ? ids.includes(x.id) : true) && x.enabled !== false && x.secret.trim() && x.kind !== 'draft',
  )
  const targets = all.filter((x) => hasBalanceProbe(x.provider))
  const initialEpoch = balanceEpoch
  let skipped = all.length - targets.length
  const lines: BalanceLine[] = []
  let ok = 0
  let dirty = false
  const batchEpoch = balanceEpoch
  for (const item of targets) {
    if (batchEpoch !== balanceEpoch) break
    const curBefore = vaultItems.value.find((x) => x.id === item.id)
    if (!curBefore || curBefore.enabled === false) { skipped += 1; continue }
    const secretAtStart = item.secret
    const isLoomy = item.provider === 'loomy'
    const ticket = Symbol()
    if (isLoomy) {
      if (initialEpoch !== balanceEpoch || !vaultItems.value.some(x => x.id === item.id && x.provider === 'loomy' && x.enabled !== false && x.secret === secretAtStart)) continue
      latestLoomy.set(item.id, ticket)
    }
    let snap: BalanceSnapshot
    try {
      const out = await probeLocalBalance(item.provider, credFor(item.secret))
      snap = {
        at: Date.now(),
        amount: out.status === 'ok' ? (out.amount ?? null) : null,
        unit: out.unit ?? 'credit',
        status: out.status,
        message: out.message,
        ...(isLoomy ? {parts:out.parts, loomyChecked:true} : {}),
        // 上游原文与候选数字只用来当场判断，**不落盘**：里面可能带邮箱/账号，备份时也会跟着走。
        raw: undefined,
        candidates: undefined,
      }
    } catch (e) {
      snap = {
        at: Date.now(),
        amount: null,
        status: 'fail',
        message: isLoomy ? '余额请求未完成，请稍后重试' : e instanceof Error ? e.message : String(e),
      }
    }
    if (isLoomy) {
      if (latestLoomy.get(item.id) !== ticket) continue
      latestLoomy.delete(item.id)
      if (!vaultItems.value.some(x => x.id === item.id && x.provider === 'loomy' && x.enabled !== false)) continue
    }
    const stillCurrent =
      batchEpoch === balanceEpoch &&
      vaultItems.value.some((x) => x.id === item.id && x.secret === secretAtStart && x.enabled !== false)
    if (!stillCurrent) {
      // 查询期间发生了备份还原/覆盖导入：整批中止，不再请求后续账号
      break
    }
    if (snap.status === 'ok') ok += 1
    dirty = true
    lines.push({
      id: item.id,
      provider: item.provider,
      nickname: item.nickname,
      status: snap.status,
      amount: snap.amount,
      message: snap.message,
    })
    vaultItems.value = vaultItems.value.map((x) => (x.id === item.id ? { ...x, balance: snap } : x))
  }
  if (dirty) await persist()
  return { lines, ok, skipped }
}

/** 某个渠道所有账号的上游余额合计（只算读到的）。 */
export function providerBalanceTotal(provider: string, unit: 'credit' | 'token' = 'credit'): number {
  return vaultItems.value
    .filter((x) => x.provider === provider)
    .reduce(
      (n, x) =>
        x.balance?.status === 'ok' && (x.balance.unit ?? 'credit') === unit ? n + (x.balance.amount ?? 0) : n,
      0,
    )
}

/** 全池按单位分账：积分和 Token 各自合计，**永不相加**。 */
export function balanceSummary(): {
  credit: { total: number; count: number; latest: number }
  token: { total: number; count: number; latest: number }
  /** 快照只按单位分开算：total 仅为积分快照合计（兼容旧字段），token 为 Token 快照，unitless 为无单位快照条数，绝不混加。 */
  snap: { total: number; count: number; credit: { total: number; count: number }; token: { total: number; count: number }; unitless: { count: number } }
} {
  const credit = { total: 0, count: 0, latest: 0 }
  const token = { total: 0, count: 0, latest: 0 }
  const snap = { total: 0, count: 0, credit: { total: 0, count: 0 }, token: { total: 0, count: 0 }, unitless: { count: 0 } }
  for (const it of vaultItems.value) {
    const b = it.balance
    if (!b || b.amount == null) continue
    if (b.status === 'imported') {
      snap.count += 1
      if (b.unit === 'token') { snap.token.total += b.amount; snap.token.count += 1 }
      else if (b.unit === 'credit') { snap.credit.total += b.amount; snap.credit.count += 1; snap.total += b.amount }
      else snap.unitless.count += 1
      continue
    }
    if (b.status !== 'ok') continue
    const bucket = (b.unit ?? 'credit') === 'token' ? token : credit
    bucket.total += b.amount
    bucket.count += 1
    if (b.at > bucket.latest) bucket.latest = b.at
  }
  return { credit, token, snap }
}

/** 跑一条本机签到一起，把结果写进这条记录。失败不抛，返回结果让界面显示。 */
export async function runVaultCheckin(id: string): Promise<CheckinOutcome> {
  await ensureLoaded()
  const item = vaultItems.value.find((x) => x.id === id)
  if (!item) return { status: 'fail', message: '这条已经不在保险箱里了' }
  const epochAtStart = balanceEpoch
  const secretAtStart = item.secret

  const outcome = await runLocalCheckin(item.provider, parseCred(item.secret))
  const gainedPts = pointsFromOutcome(outcome)
  let creditedAmount = 0
  const log: CheckinLog = {
    at: Date.now(),
    day: todayKey(),
    status: outcome.status,
    message: outcome.message,
    points: gainedPts > 0 ? `+${gainedPts}` : outcome.points,
  }
  if (epochAtStart !== balanceEpoch || !vaultItems.value.some((x) => x.id === id && x.secret === secretAtStart)) {
    return { ...outcome, addedCredits: 0, message: `${outcome.message}（执行期间账号数据被还原/变更，本次结果未写入当前账号）` }
  }
  vaultItems.value = vaultItems.value.map((x) => {
    if (x.id !== id) return x
    const next = { ...x, lastCheckin: log, checkinHistory: [log, ...(x.checkinHistory ?? [])].slice(0, 60) }
    // 签到所得积分入积分池：按批次记到期时间（默认 30 天有效），消费时先用临期的。
    // 只给「本次新签到成功」建积分批次；「already（今日已签）」可能是换机重进后的返回，
    // 且上游文案常带余额数字，重复入账容易把余额算成新积分。同一天同渠道只记一次。
    const sameDayLogged = (x.creditBatches ?? []).some(
      (b) => todayKey(b.createdAt) === log.day && b.source === `${providerName(x.provider)} 签到`,
    )
    const shouldRecord = outcome.status === 'success' && gainedPts > 0 && !sameDayLogged
    if (shouldRecord) {
      creditedAmount = gainedPts
      const batch: CreditBatch = {
        id: `cb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        amount: gainedPts,
        expireAt: Date.now() + 30 * 24 * 3600 * 1000,
        source: `${providerName(x.provider)} 签到`,
        createdAt: Date.now(),
        note: outcome.message,
        // 30 天是本机估算，不是渠道给的到期时间：到期日历里要标「本机估算」。
        expirySource: 'estimate',
      }
      next.creditBatches = [...(x.creditBatches ?? []), batch]
    }
    return next
  })
  await persist()
  return { ...outcome, addedCredits: creditedAmount }
}

export async function clearVault(): Promise<void> {
  await ensureLoaded()
  balanceEpoch += 1
  vaultItems.value = []
  await Preferences.remove({ key: KEY_ITEMS })
}

/* ------------------------------ 推送到 Hub ------------------------------ */

/**
 * 各渠道「粘贴型凭据」的落库方法（逐字对齐上游 `src/jet-hub-rpc.ts`）。
 * 不在这张表里的渠道 ⇒ 只能靠宿主开授权页/扫码，本机存下来也推不上去。
 */
const PASTE_METHOD: Record<string, { method: string; field: 'cookie' | 'apiKey' }> = {
  modelscope: { method: 'modelscope.addAccount', field: 'apiKey' },
  qiniu: { method: 'qiniu.addAccount', field: 'apiKey' },
  baizhi: { method: 'baizhi.addAccount', field: 'apiKey' },
  opencode: { method: 'opencode.addAccount', field: 'apiKey' },
  monkeycode: { method: 'monkeycode.addAccount', field: 'apiKey' },
  monkeycodeintl: { method: 'monkeycodeintl.addAccount', field: 'apiKey' },
  today: { method: 'today.addAccount', field: 'cookie' },
  todayintl: { method: 'todayintl.addAccount', field: 'cookie' },
}

/** 这家能不能只靠一段凭据推上去（决定界面上要不要给「推送」按钮）。 */
export function canPushProvider(provider: string): boolean {
  if (provider === 'doubao') return true
  return PASTE_METHOD[provider] !== undefined
}

async function pushOne(item: VaultItem): Promise<void> {
  if (!hasHubConfig()) {
    throw new ApiError('还没连 Hub：先填地址和密钥，或去「连接」页连上', 'no-config')
  }
  if (item.kind === 'draft' || !item.secret) {
    throw new ApiError('这条只有名字，没有凭据 —— 得在 Hub 那边完成一次授权', 'draft-only')
  }
  if (item.kind === 'anonymous') {
    await rpc('opencode.addAnonymous', {})
    return
  }
  const cred = credFor(item.secret)
  const spec = PASTE_METHOD[item.provider]
  if (spec) {
    // item.secret 可能是 captureSecret 产出的 {cookie, token} JSON，绝不能整段当 Cookie 推给 Hub
    const val = spec.field === 'cookie'
      ? (cred.cookie || '').trim()
      : (cred.apiKey || cred.token || (item.secret.trim().startsWith('{') ? '' : item.secret.trim()))
    if (!val) {
      throw new ApiError(
        spec.field === 'cookie' ? '这条凭据里没有可推送的 Cookie（解析结果为空）' : '这条凭据里没有可推送的 API Key',
        'bad-secret',
      )
    }
    await rpc(spec.method, { [spec.field]: val })
    return
  }
  if (item.provider === 'doubao') {
    const cookie = (cred.cookie || '').trim()
    if (!cookie) throw new ApiError('这条凭据里没有可推送的 Cookie（解析结果为空）', 'bad-secret')
    await createAccount({ provider: 'doubao', mode: 'cookie', cookie })
    return
  }
  throw new ApiError(
    `「${item.provider}」在 Hub 那边要靠浏览器授权或扫码，一段凭据推不过去；连上 Hub 后到账号页点「添加」完成一次授权即可`,
    'needs-browser',
  )
}

/** 推单条：成功就打上 `pushedAt`，失败把原因写进 `pushError` 并抛出。 */
export async function pushVaultItem(id: string): Promise<void> {
  await ensureLoaded()
  const item = vaultItems.value.find((x) => x.id === id)
  if (!item) throw new ApiError('这条已经不在保险箱里了', 'missing')
  try {
    await pushOne(item)
    vaultItems.value = vaultItems.value.map((x) =>
      x.id === id ? { ...x, pushedAt: Date.now(), pushError: undefined } : x,
    )
    await persist()
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    vaultItems.value = vaultItems.value.map((x) => (x.id === id ? { ...x, pushError: msg } : x))
    await persist()
    throw e
  }
}

export interface PushAllResult {
  ok: number
  failed: number
  errors: string[]
}

/** 批量推：一条失败不影响下一条，最后汇总。 */
export async function pushAllVaultItems(): Promise<PushAllResult> {
  await ensureLoaded()
  const targets = vaultItems.value.filter((x) => !x.pushedAt)
  const result: PushAllResult = { ok: 0, failed: 0, errors: [] }
  for (const item of targets) {
    try {
      await pushVaultItem(item.id)
      result.ok += 1
    } catch (e) {
      result.failed += 1
      const msg = e instanceof Error ? e.message : String(e)
      result.errors.push(`${item.nickname}：${msg}`)
    }
  }
  return result
}

/* ------------------------------ 导出 / 导入 ------------------------------ */

const ITERATIONS = 210_000

export interface VaultEnvelope {
  v: 1
  kind: 'jethub-vault'
  enc: 'AES-GCM'
  kdf: 'PBKDF2-SHA256'
  iter: number
  salt: string
  iv: string
  data: string
}

export interface VaultPayload {
  v: 1
  kind: 'jethub-vault-payload'
  exportedAt: string
  items: Array<Omit<VaultItem, 'pushError'>>
}

async function deriveKey(pass: string, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(new TextEncoder().encode(pass)),
    'PBKDF2',
    false,
    ['deriveKey'],
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: toArrayBuffer(salt), iterations: ITERATIONS, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/** 导出：`passphrase` 为空则出明文 JSON（方便在电脑上直接看/改）。 */
export async function exportVault(passphrase = ''): Promise<string> {
  await ensureLoaded()
  const payload: VaultPayload = {
    v: 1,
    kind: 'jethub-vault-payload',
    exportedAt: new Date().toISOString(),
    items: vaultItems.value.map(({ pushError: _drop, ...rest }) => rest),
  }
  const plain = JSON.stringify(payload, null, 2)
  if (!passphrase) return plain
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveKey(passphrase, salt)
  const buf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(new TextEncoder().encode(plain)),
  )
  const env: VaultEnvelope = {
    v: 1,
    kind: 'jethub-vault',
    enc: 'AES-GCM',
    kdf: 'PBKDF2-SHA256',
    iter: ITERATIONS,
    salt: b64encode(salt),
    iv: b64encode(iv),
    data: b64encode(new Uint8Array(buf)),
  }
  return JSON.stringify(env, null, 2)
}

function isVaultEnvelope(v: unknown): v is VaultEnvelope {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return o.kind === 'jethub-vault' && typeof o.data === 'string' && typeof o.salt === 'string'
}

async function payloadOf(text: string, passphrase: string): Promise<VaultPayload> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ApiError('这不是 JSON，检查是不是复制全了', 'bad-json')
  }
  if (isVaultEnvelope(parsed)) {
    if (!passphrase) throw new ApiError('这份导出是加密的，需要输入当时的备份口令', 'need-passphrase')
    const key = await deriveKey(passphrase, b64decode(parsed.salt))
    let plain: string
    try {
      const buf = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(b64decode(parsed.iv)) },
        key,
        toArrayBuffer(b64decode(parsed.data)),
      )
      plain = new TextDecoder().decode(buf)
    } catch {
      throw new ApiError('口令不对，解不开这份备份', 'bad-passphrase')
    }
    return JSON.parse(plain) as VaultPayload
  }
  const o = parsed as VaultPayload
  if (o?.kind !== 'jethub-vault-payload' || !Array.isArray(o.items)) {
    throw new ApiError('格式不对：需要本 App 导出的保险箱文件（明文 JSON 或加密信封）', 'bad-shape')
  }
  return o
}

export interface ImportVaultResult {
  added: number
  skipped: number
  /** 新进来的条目里带「备份快照」余额的条数（只做展示，不进实时合计）。 */
  snapshots?: number
  /** 本次新增中属于草稿/匿名空条目数。 */
  draftsAdded?: number
  /** 本次新增中有凭据的有效账号数。 */
  credsAdded?: number
}

export type VaultImportMode = 'merge' | 'replace'

/** 把导出的条目规范化成可入库的结构（保留积分、签到记录等附加信息）。 */
/** 导入条目：`balance` 允许是备份里那个裸数字（会被包成「快照」）。 */
export type ImportableItem = Omit<Partial<VaultItem>, 'balance'> & {
  balance?: BalanceSnapshot | number | null
}

function normalizeImported(raw: ImportableItem, usedIds: Set<string> = new Set()): VaultItem | null {
  // 渠道名可能是 `qodercn_account_8684a004` 这类 key：归一成渠道 id，否则界面按 id 过滤时它永远不出现。
  const provider = normalizeProviderKey(String(raw.provider ?? '')) || String(raw.provider ?? '').trim()
  if (!provider) return null
  const secret = normalizeCredSecret(String(raw.secret ?? ''))
  const rawKind = (raw.kind ?? 'cookie') as VaultKind
  const hasNote = typeof raw.note === 'string' && raw.note.trim().length > 0
  // 合法草稿：显式 kind=draft/anonymous，或无凭据但带草稿备注的旧导出条目；只有渠道名的空壳返回 null
  const isDraftLike = rawKind === 'draft' || rawKind === 'anonymous' || (!!hasNote && !secret)
  if (!secret && !isDraftLike) return null
  const kind: VaultKind = !secret && rawKind !== 'anonymous' ? 'draft' : rawKind
  const looksJson = secret.trim().startsWith('{')
  // 优先保留原账号 ID：扣分流水 debits.accountId、账本 accountId、网关账号绑定都引用它。
  // 仅当空串或与同批已存在的 ID 撞车时才换新 ID，并把 debits 里的 accountId 同步改过去。
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : ''
  const itemId = rawId && !usedIds.has(rawId) ? rawId : newId()
  usedIds.add(itemId)
  const validBatches = Array.isArray(raw.creditBatches)
    ? (raw.creditBatches as VaultItem['creditBatches'])!.map((b) => ({ ...b }))
    : undefined
  const batchIds = new Set((validBatches ?? []).map((b) => b.id))
  const debits: VaultDebit[] | undefined = Array.isArray(raw.debits)
    ? (raw.debits as VaultDebit[])
        .filter((d) => d && typeof d.key === 'string' && Number.isFinite(d.amount) && d.amount > 0)
        .map((d) => ({
          ...d,
          accountId: itemId,
          parts: Array.isArray(d.parts)
            ? d.parts
                .filter((pt) => pt && typeof pt.batchId === 'string' && Number.isFinite(pt.amount) && pt.amount > 0)
                .map((pt) => ({ ...pt }))
            : [],
        }))
        // 只保留批次的 parts 若批次存在（批次被合并/清理时旧 parts 不悬空影响展示）
        .map((d) => ({
          ...d,
          parts: batchIds.size ? d.parts.filter((pt) => batchIds.has(pt.batchId)) : d.parts,
        }))
    : undefined
  return {
    id: itemId,
    provider,
    nickname: String(raw.nickname ?? '').trim() || providerName(provider) || provider,
    enabled: raw.enabled !== false,
    kind: looksJson && kind !== 'anonymous' ? 'json' : kind,
    secret,
    createdAt: Number(raw.createdAt) || Date.now(),
    note: typeof raw.note === 'string' ? raw.note : undefined,
    lastCheckin: raw.lastCheckin,
    checkinHistory: Array.isArray(raw.checkinHistory) ? raw.checkinHistory : undefined,
    creditBatches: validBatches,
    debits,
    // 备份里自带的分：当「快照」收下，界面标明不是刚查的；一次「刷新积分」就会被实时值覆盖。
    balance: snapshotFromImport(raw.balance),
  }
}

function snapshotFromImport(v: BalanceSnapshot | number | null | undefined): BalanceSnapshot | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
    return {
      at: Date.now(),
      amount: v,
      unit: 'credit',
      status: 'imported',
      message: '备份文件里带的旧数（不是刚查的），点「刷新积分」换成上游实时值',
    }
  }
  if (v && typeof v === 'object' && 'status' in v) {
    const raw = v as BalanceSnapshot
    // 备份还原回来的余额对象一律按快照处理（即使原文件里 status 是 ok），只作参考、不进实时合计
    return {
      at: typeof raw.at === 'number' && Number.isFinite(raw.at) && raw.at > 0 ? raw.at : Date.now(),
      amount: typeof raw.amount === 'number' && Number.isFinite(raw.amount) ? raw.amount : null,
      unit: raw.unit === 'token' ? 'token' : raw.unit === 'credit' ? 'credit' : undefined,
      status: 'imported',
      message: '备份文件里的旧余额快照（保留原时间与单位，非实时查询），点「刷新积分」更新',
    }
  }
  return undefined
}

/** 直接按条目导入：merge = 只补新的（同渠道+同凭据跳过），replace = 清空后整体还原。 */
export async function importVaultItems(
  items: ImportableItem[],
  mode: VaultImportMode = 'merge',
  preview = false,
): Promise<ImportVaultResult> {
  await ensureLoaded()
  if (!Array.isArray(items)) throw new Error('账号记录格式不符')
  const base = mode === 'replace' ? [] : [...vaultItems.value]
  const seenSecrets = new Set(
    base.filter((x) => !!x.secret).map((x) => `${normalizeProviderKey(x.provider) || x.provider}\u0000${x.secret}`),
  )
  const seenDraftIds = new Set<string>()
  const seenDraftOriginIds = new Set<string>()
  const draftFingerprints = new Set<string>()
  const fpOf = (provider: string, nickname?: string, note?: string) => `${provider}\u0000${(nickname ?? '').trim()}\u0000${(note ?? '').trim()}`
  for (const x of base) {
    if (x.secret) continue
    seenDraftIds.add(`id:${x.id}`)
    if (x.originId) seenDraftOriginIds.add(x.originId)
    draftFingerprints.add(fpOf(x.provider, x.nickname, x.note))
  }
  let added = 0
  let skipped = 0
  let snapshots = 0
  let draftsAdded = 0
  let credsAdded = 0
  const next = [...base]
  // 判重只针对导入后新增的条目，usedIds 始终保护当前库内已有 ID 不被撞车覆盖
  const usedIds = new Set(base.map((x) => x.id))
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') {
      skipped += 1
      continue
    }
    const rawSecret = normalizeCredSecret(String(raw.secret ?? ''))
    const rawProvider = normalizeProviderKey(String(raw.provider ?? '')) || String(raw.provider ?? '').trim()
    const rawId = typeof raw.id === 'string' ? raw.id.trim() : ''
    // 先按原始凭据或原始草稿 ID 判重，再调 normalizeImported：否则同一条空草稿会被先换新 ID 而绕开判重
    if (rawSecret) {
      if (seenSecrets.has(`${rawProvider}\u0000${rawSecret}`)) {
        skipped += 1
        continue
      }
    } else if (rawId && (seenDraftIds.has(`id:${rawId}`) || seenDraftOriginIds.has(rawId))) {
      skipped += 1
      continue
    } else if (!rawId) {
      // 无原始 ID 草稿：用「渠道 + 昵称 + 备注」稳定指纹判重，同一份反复合并不膨胀
      const rawNick = String(raw.nickname ?? '').trim() || providerName(rawProvider) || rawProvider
      const rawNote = typeof raw.note === 'string' ? raw.note : ''
      if (draftFingerprints.has(fpOf(rawProvider, rawNick, rawNote))) { skipped += 1; continue }
    }
    const item = normalizeImported(raw, usedIds)
    if (!item) {
      skipped += 1
      continue
    }
    if (!item.secret) item.originId = rawId || item.originId
    if (rawSecret) { seenSecrets.add(`${item.provider}\u0000${item.secret}`); credsAdded += 1 }
    else {
      seenDraftIds.add(`id:${item.id}`)
      if (rawId) seenDraftOriginIds.add(rawId)
      draftFingerprints.add(fpOf(item.provider, item.nickname, item.note))
      draftsAdded += 1
    }
    if (item.balance?.status === 'imported') snapshots += 1
    next.push(item)
    added += 1
  }
  // 快照数直接数本次实际纳入的条目（预览/覆盖/等长替换都准确），不再用 slice(旧长度) 错位截取
  if (preview) return { added, skipped, snapshots, draftsAdded, credsAdded }
  balanceEpoch += 1
  vaultItems.value = next
  await persist()
  return { added, skipped, snapshots, draftsAdded, credsAdded }
}

/** 导入：按「渠道 + 凭据」判重；默认 merge，replace 会先清空本机再还原。 */
export async function importVault(
  text: string,
  passphrase = '',
  mode: VaultImportMode = 'merge',
  preview = false,
): Promise<ImportVaultResult> {
  await ensureLoaded()
  const payload = await payloadOf(text, passphrase)
  return importVaultItems(payload.items as Array<Partial<VaultItem>>, mode, preview)
}
