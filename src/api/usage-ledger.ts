/**
 * 本机用量账本（不经过任何 Hub / 服务器，只落 SharedPreferences）。
 *
 * 并发安全：所有「首次读取 → 改内存 → 写 Preferences」全部走同一条 Promise 串行队列。
 * 绝不在异步读取完成前把 loaded 置 true —— 否则读旧数据期间追加的新记录会被旧数据盖掉。
 */
import { Preferences } from '@capacitor/preferences'
import { shallowRef } from 'vue'
import { reconcile, newId, type Receipt } from './ac/finance'

const KEY = 'aicenter.usage.ledger'
const CAP = 1500

export interface UsageEntry {
  /** 独立行 ID：删除/定位用这一列，不用时间戳（同毫秒两条会一起被删掉）。 */
  rowId?: string
  at: number
  /** chat = App 内对话；gateway = 外部客户端打本机 /v1；ofm = 免费通道 */
  source: 'chat' | 'gateway' | 'ofm'
  provider: string
  accountId?: string
  account?: string
  model: string
  prompt: number
  completion: number
  total: number
  /** 上游明确回报的积分/额度消耗；null = 上游没给，不是 0。 */
  credits: number | null
  /** false = 这次请求成功/失败了但上游没回 usage，prompt/completion/total 是占位 0，不是「明确 0 消耗」。 */
  usageKnown?: boolean
  failed?: boolean
  /** 请求编号：App 内对话发起时生成，网关与本机账本用同一个编号才能合并去重。 */
  requestId?: string
  /** 积分计量单位：只有 `credit` 才允许拿去扣积分池。 */
  creditUnit?: string
  /** 网关记账版本：1 = 带请求编号与单位；缺省 = 旧记录。 */
  traceVersion?: number
  /** 网关侧记录（用于判断「本机 + 网关混着、又缺共同编号」）。 */
  native?: boolean
  /** 同一编号两侧字段打架 → 这笔的合计不可信。 */
  conflict?: boolean
  creditConflict?: boolean
}

export const usageTick = shallowRef(0)

let entries: UsageEntry[] | null = null
let tail: Promise<unknown> = Promise.resolve()

/** 恢复/回滚期间在入队前拦住新写入；已入队的写由 drainUsageLedger 排空。 */
let writePause: { promise: Promise<void>; release: () => void } | null = null

export function pauseLedgerWrites(): () => void {
  if (writePause) return writePause.release
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  const token = {
    promise,
    release: () => {
      if (writePause === token) writePause = null
      release()
    },
  }
  writePause = token
  return token.release
}

/** 等当前已排队的账本读写全部落盘（配合 pauseLedgerWrites 调用，不会被新写入插队）。 */
export function drainUsageLedger(): Promise<void> {
  return serial(async () => undefined)
}

/** 把一条历史记录规整成合法结构（补 rowId、把旧版 App 对话从 gateway 纠正回 chat）。 */
function normalizeRow(raw: UsageEntry): { row: UsageEntry; changed: boolean } {
  let changed = false
  const row: UsageEntry = { ...raw }
  if (typeof row.rowId !== 'string' || !row.rowId) {
    row.rowId = newId()
    changed = true
  }
  if (row.source === 'gateway' && row.account === 'App 对话' && row.native !== true) {
    row.source = 'chat'
    changed = true
  }
  if (!Number.isFinite(row.prompt)) { row.prompt = 0; changed = true }
  if (!Number.isFinite(row.completion)) { row.completion = 0; changed = true }
  if (!Number.isFinite(row.total)) { row.total = 0; changed = true }
  if (row.usageKnown === undefined) {
    // 明确有 token 数才算已知；只有积分而 token 全 0 的外部网关流水不能当成已上报 0 Token
    row.usageKnown = row.prompt > 0 || row.completion > 0 || row.total > 0 || !(row.source === 'gateway' || (row.native && row.credits != null))
  }
  return { row, changed }
}

async function saveNow(next: UsageEntry[]): Promise<void> {
  await Preferences.set({ key: KEY, value: JSON.stringify(next.slice(0, CAP)) })
  entries = next.slice(0, CAP)
}

/** 串行执行一段「读-改-写」，前一个失败也不会把队列卡死。 */
function serial<T>(work: () => Promise<T>): Promise<T> {
  const next = tail.then(work, work)
  tail = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

async function loadInSerial(): Promise<UsageEntry[]> {
  // 每次串行读写都从 Preferences 重读：恢复/回滚会绕过本模块直接改磁盘，
  // 若复用旧内存列表，下一笔追加就会把内存里的临时数据重新盖回已回滚的原账本。
  const { value } = await Preferences.get({ key: KEY })
  let parsed: unknown = []
  if (value) {
    parsed = JSON.parse(value)
    if (!Array.isArray(parsed)) throw new Error('用量账本数据格式异常')
  }
  let changed = false
  const list: UsageEntry[] = []
  for (const it of parsed as UsageEntry[]) {
    // 非对象或缺合法 at 的行只跳过展示，绝不在读账本时把磁盘原文件清洗改写（防 '[null]' 把原账本静默清成空数组）
    if (!it || typeof it !== 'object' || Array.isArray(it) || typeof it.at !== 'number' || !Number.isFinite(it.at)) continue
    const n = normalizeRow(it)
    list.push(n.row)
    if (n.changed) changed = true
  }
  void changed
  list.sort((a, b) => b.at - a.at)
  entries = list.slice(0, CAP)
  return entries
}


/**
 * 严格校验账本字符串（恢复预览/写入前调用）：
 * 必须是 JSON 数组，且每一项都是带有限数值 at 的非空对象；统计无效行数，不静默丢行。
 */
export function validateUsageLedgerJson(raw: string): { ok: boolean; total: number; invalid: number } {
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return { ok: false, total: 0, invalid: 1 } }
  if (!Array.isArray(parsed)) return { ok: false, total: 0, invalid: 1 }
  let invalid = 0
  for (const it of parsed) {
    if (!it || typeof it !== 'object' || Array.isArray(it) || typeof (it as UsageEntry).at !== 'number' || !Number.isFinite((it as UsageEntry).at)) invalid += 1
  }
  return { ok: invalid === 0, total: parsed.length, invalid }
}

/** 外部直接写 Preferences 恢复备份后调用，强制丢弃内存缓存重新读盘。 */
export async function reloadUsageLedger(): Promise<void> {
  return serial(async () => {
    entries = null
    await loadInSerial()
    usageTick.value += 1
  })
}

export function numOf(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

const CREDIT_KEYS = ['credits', 'credit', 'cost', 'cost_credits', 'points', 'total_credits', 'credits_used', 'charged']

/**
 * 从上游响应里找「这次扣了多少积分」。只认明确字段名，
 * token 数（prompt_tokens 之类）一律不碰，避免把 token 当积分。
 */
export function creditsOf(source: unknown, depth = 0): number | null {
  if (!source || typeof source !== 'object' || depth > 3) return null
  const obj = source as Record<string, unknown>
  for (const key of CREDIT_KEYS) {
    const v = obj[key]
    if (typeof v === 'number' && Number.isFinite(v)) {
      // `cost` / `charged` 这类字段可能是金额或 Token：单位不是积分就不当积分用。
      if ((key === 'cost' || key === 'charged') && !['credit', 'credits', 'points'].includes(String(obj.creditUnit ?? obj.unit ?? '').toLowerCase()))
        continue
      return v
    }
    if (v && typeof v === 'object') {
      const nested = creditsOf(v, depth + 1)
      if (nested != null) return nested
    }
  }
  for (const key of ['usage', 'data', 'meta', 'stats', 'billing']) {
    const v = obj[key]
    if (v && typeof v === 'object') {
      const nested = creditsOf(v, depth + 1)
      if (nested != null) return nested
    }
  }
  return null
}

export async function recordUsage(input: {
  source: UsageEntry['source']
  provider: string
  accountId?: string
  account?: string
  model: string
  prompt?: number
  completion?: number
  total?: number
  credits?: number | null
  usageKnown?: boolean
  failed?: boolean
  at?: number
  requestId?: string
  creditUnit?: string
  traceVersion?: number
  native?: boolean
}): Promise<void> {
  // 在进串行队列之前挂起，避免占住队列让 drainUsageLedger 互相等待
  if (writePause) await writePause.promise
  return serial(async () => {
    const cur = await loadInSerial()
    const prompt = numOf(input.prompt)
    const completion = numOf(input.completion)
    const total = input.total != null ? numOf(input.total) : prompt + completion
    const usageKnown = input.usageKnown ?? (prompt > 0 || completion > 0 || total > 0 || (input.credits != null && input.source !== 'gateway' && !input.native))
    const row: UsageEntry = {
      rowId: newId(),
      at: input.at ?? Date.now(),
      source: input.source,
      provider: input.provider || 'unknown',
      accountId: input.accountId,
      account: input.account,
      model: input.model || '（未知模型）',
      prompt,
      completion,
      total,
      credits: input.credits ?? null,
      usageKnown,
      failed: input.failed === true,
      requestId: input.requestId,
      creditUnit: input.creditUnit,
      traceVersion: input.traceVersion,
      native: input.native,
    }
    await saveNow([row, ...cur])
    usageTick.value += 1
  })
}

/** 本机账本 + 网关流水按「请求编号」合并去重；网关行结构已兼容 Receipt。 */
export function mergeUsage(app: UsageEntry[], gw: Receipt[]): UsageEntry[] {
  // 外部传入的本地行若没规范化过，先补 rowId 并纠正旧版来源标签
  const normApp = app.map((r) => normalizeRow(r).row)
  const gwTagged = gw.map((g) => ({ ...g, native: g.native ?? true })) as unknown as UsageEntry[]
  return reconcile(normApp as unknown as Receipt[], gwTagged as unknown as Receipt[]).map(
    (r) => normalizeRow(r as unknown as UsageEntry).row,
  ) as UsageEntry[]
}

export async function usageEntries(): Promise<UsageEntry[]> {
  return serial(async () => {
    const cur = await loadInSerial()
    return cur.map((e) => ({ ...e }))
  })
}

export async function clearUsage(): Promise<void> {
  if (writePause) await writePause.promise
  return serial(async () => {
    await loadInSerial()
    await saveNow([])
    usageTick.value += 1
  })
}

/** 按独立 rowId 删除一条，绝不会误删同毫秒的另一条。 */
export async function deleteUsageRow(rowId: string): Promise<void> {
  if (writePause) await writePause.promise
  return serial(async () => {
    const cur = await loadInSerial()
    const next = cur.filter((e) => e.rowId !== rowId)
    if (next.length === cur.length) return
    await saveNow(next)
    usageTick.value += 1
  })
}

/** 兼容旧调用：只删第一条匹配该时间戳的记录（新代码请用 deleteUsageRow）。 */
export async function deleteUsageAt(at: number): Promise<void> {
  return serial(async () => {
    const cur = await loadInSerial()
    const idx = cur.findIndex((e) => e.at === at)
    if (idx < 0) return
    const next = cur.slice(0, idx).concat(cur.slice(idx + 1))
    await saveNow(next)
    usageTick.value += 1
  })
}

export interface UsageRow {
  key: string
  label: string
  sub: string
  calls: number
  prompt: number
  completion: number
  total: number
  credits: number
  creditsKnown: number
  /** 上报了 token 用量（usageKnown !== false）的记录条数。 */
  usageKnown: number
  /** 未上报 token 用量的记录条数（token 不求和）。 */
  unknownUsage: number
  errors: number
  last: number
  models: string[]
}

function rowOf(key: string, label: string, sub: string): UsageRow {
  return {
    key,
    label,
    sub,
    calls: 0,
    prompt: 0,
    completion: 0,
    total: 0,
    credits: 0,
    creditsKnown: 0,
    usageKnown: 0,
    unknownUsage: 0,
    errors: 0,
    last: 0,
    models: [],
  }
}

function add(row: UsageRow, e: UsageEntry): void {
  row.calls += 1
  if (e.usageKnown === false) {
    row.unknownUsage += 1
  } else {
    row.usageKnown += 1
    row.prompt += numOf(e.prompt)
    row.completion += numOf(e.completion)
    row.total += numOf(e.total)
  }
  if (e.credits != null) {
    row.credits += e.credits
    row.creditsKnown += 1
  }
  if (e.failed) row.errors += 1
  if (e.at > row.last) row.last = e.at
  if (e.model && !row.models.includes(e.model)) row.models.push(e.model)
}

/** 按「渠道 + 账号」摊开。 */
export function byAccount(list: UsageEntry[]): UsageRow[] {
  const map = new Map<string, UsageRow>()
  for (const e of list) {
    const key = `${e.provider}::${e.accountId ?? e.account ?? '-'}`
    let row = map.get(key)
    if (!row) {
      row = rowOf(key, e.account || e.accountId || '渠道默认账号', e.provider)
      map.set(key, row)
    }
    add(row, e)
  }
  return [...map.values()].sort((a, b) => b.credits - a.credits || b.total - a.total)
}

/** 按「模型」摊开（同名模型来自不同渠道会分开）。 */
export function byModel(list: UsageEntry[]): UsageRow[] {
  const map = new Map<string, UsageRow>()
  for (const e of list) {
    const key = `${e.provider}::${e.model}`
    let row = map.get(key)
    if (!row) {
      row = rowOf(key, e.model, e.provider)
      map.set(key, row)
    }
    add(row, e)
  }
  return [...map.values()].sort((a, b) => b.total - a.total || b.calls - a.calls)
}

export function byDay(list: UsageEntry[]): UsageRow[] {
  const map = new Map<string, UsageRow>()
  for (const e of list) {
    const d = new Date(e.at)
    const p = (n: number) => String(n).padStart(2, '0')
    const key = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    let row = map.get(key)
    if (!row) {
      row = rowOf(key, key, '')
      map.set(key, row)
    }
    add(row, e)
  }
  return [...map.values()].sort((a, b) => b.key.localeCompare(a.key))
}
