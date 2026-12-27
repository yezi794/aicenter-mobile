/**
 * 本机对账（离线，无网络）：微单位换算、请求号、回执合并、FEFO 扣减、到期日历、状态分类。
 *
 * 三条不可越过的线（来自 Plus 补丁的 spec，也是这个 App 一直的规矩）：
 *  1. **不猜数**：微单位换算不了（浮点表示不了、非安全整数）一律返回 null，交给人工核验；
 *  2. **不混单位**：只有 `creditUnit === 'credit'` 才允许扣积分池，Token / 金额一律不折算；
 *  3. **不重复扣**：同一 `requestId + provider + model` 视为同一笔，只扣一次。
 */
import type { BalanceSnapshot, CreditBatch, VaultItem } from '../vault'

const SCALE = 1000000

export type Unit = 'credit' | 'token' | string

export interface Receipt {
  at: number
  provider: string
  model: string
  requestId?: string | null
  accountId?: string | null
  credits?: number | null
  creditUnit?: Unit | null
  total?: number | null
  prompt?: number | null
  completion?: number | null
  failed?: boolean
  /** 上游是否上报了 token usage（false = 未上报，token 不当 0 消耗统计）。 */
  usageKnown?: boolean
  conflict?: boolean
  creditConflict?: boolean
  traceVersion?: number
  source?: string
  native?: boolean
  rowId?: string
}

/** 转成「百万分之一」整数；表示不了就 null，不做四舍五入糊过去。 */
export function micros(n: unknown): number | null {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null
  const v = Math.round(n * SCALE)
  return Number.isSafeInteger(v) && Math.abs(v / SCALE - n) < 1e-12 && !(n > 0 && v === 0) ? v : null
}

export function newId(): string {
  const r = crypto.getRandomValues(new Uint8Array(16))
  return 'ac-' + Array.from(r, (x) => x.toString(16).padStart(2, '0')).join('')
}

export function receiptKey(r: Receipt): string | null {
  return typeof r.requestId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(r.requestId) && r.provider && r.model
    ? JSON.stringify([r.provider, r.model, r.requestId])
    : null
}

/** App 内账本 + 网关账本合流：同请求号合并，字段冲突标 conflict（积分冲突则不显示合计）。 */
export function reconcile(app: Receipt[], gw: Receipt[]): Receipt[] {
  const all: Receipt[] = []
  const seen = new Map<string, Receipt>()
  for (const row of [...app, ...gw]) {
    const id = receiptKey(row)
    const first = id ? seen.get(id) : undefined
    if (!first) {
      const copy: Receipt = { ...row }
      all.push(copy)
      if (id) seen.set(id, copy)
      continue
    }
    if (first.failed !== row.failed && first.failed === true) {
      const old = { ...first }
      Object.assign(first, row)
      if (!old.native) Object.assign(first, { native: false, rowId: old.rowId, source: old.source })
    }
    if (row.failed === true && !first.failed) continue
    for (const k of ['accountId', 'credits', 'total', 'prompt', 'completion', 'creditUnit'] as const) {
      const cur = first[k]
      const next = row[k]
      if (cur == null) {
        ;(first as unknown as Record<string, unknown>)[k] = next ?? null
      } else if (next != null && cur !== next) {
        first.conflict = true
        if (k === 'credits') first.creditConflict = true
      }
    }
    if (first.creditConflict) first.credits = null
  }
  return all.sort((a, b) => b.at - a.at)
}

export interface DatedBatch extends CreditBatch {
  /** 批次原始金额（未扣前）。 */
  original: number
  remaining?: number
  /** 剩余量算不出来或日期不可信 → 整批不参与扣减。 */
  invalid: boolean
  expired: boolean
  daysLeft: number
  expireAt: number
  createdAt: number
}

/** 有效批次：FEFO 排序（到期早的先，同到期先领的先，再按 id 稳定）。 */
export function batches(item: VaultItem | undefined, at = Date.now()): DatedBatch[] {
  const raw = (item?.creditBatches ?? []) as Array<CreditBatch & { remaining?: number; expireAt: number; createdAt: number }>
  return raw
    .filter((b) => b && micros(b.amount) !== null && (micros(b.amount) as number) > 0)
    .map((b) => {
      const left = micros(b.remaining ?? b.amount)
      const valid = left != null && (left as number) <= (micros(b.amount) as number)
      const dated = Number.isSafeInteger(b.expireAt) && b.expireAt >= 0
      return {
        ...b,
        original: b.amount,
        amount: valid ? (left as number) / SCALE : 0,
        invalid: !valid || !dated,
        expired: dated && b.expireAt > 0 && b.expireAt <= at,
        daysLeft: b.expireAt === 0 ? Number.POSITIVE_INFINITY : dated ? Math.ceil((b.expireAt - at) / 86400000) : 0,
      }
    })
    .filter((b) => !b.invalid && b.amount > 0)
    .sort(
      (a, b) =>
        (a.expireAt || Number.POSITIVE_INFINITY) - (b.expireAt || Number.POSITIVE_INFINITY) ||
        a.createdAt - b.createdAt ||
        String(a.id).localeCompare(String(b.id)),
    )
}

export interface DebitLog {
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

export type DebitResult = { ok: true; log: DebitLog; items: VaultItem[] } | { ok: false; reason: string }

/** 从某个账号扣指定回执的积分（FEFO，不够整笔不扣）。approved=true 表示用户已人工确认。 */
export function debit(items: VaultItem[], row: Receipt, accountId: string | null, approved = false): DebitResult {
  const key = receiptKey(row)
  const amount = micros(row.credits)
  const acct = items.find((x) => x.id === accountId)
  const reject = (reason: string): DebitResult => ({ ok: false, reason })
  if (!key || row.conflict || row.failed || !(amount !== null && amount > 0) || !Number.isSafeInteger(row.at) || row.at <= 0 || row.at > Date.now() + 60000)
    return reject('缺少可靠的请求 ID、时间或扣分回执')
  if (row.creditUnit != null && row.creditUnit !== 'credit') return reject('计量单位不是积分')
  if (!acct || acct.provider !== row.provider || !accountId || (row.accountId && row.accountId !== accountId))
    return reject('渠道或账号不匹配')
  if (!approved && (!row.accountId || row.creditUnit !== 'credit')) return reject('请核对账号和上游积分回执')
  if (items.some((x) => (x.debits ?? []).some((d) => d.key === key))) return reject('这笔已记账')
  const before = (acct.creditBatches ?? []) as CreditBatch[]
  if (new Set(before.map((b) => b.id)).size !== before.length || before.some((b) => !b.id)) return reject('批次标识异常')
  let need = amount
  const parts: DebitLog['parts'] = []
  for (const b of batches(acct, row.at)) {
    if (b.expired || !Number.isSafeInteger(b.createdAt) || b.createdAt > row.at) continue
    const use = Math.min(need, micros(b.amount) as number)
    if (use) parts.push({ batchId: b.id, amount: use / SCALE, expires: b.expireAt, createdAt: b.createdAt })
    need -= use
    if (!need) break
  }
  if (need) return reject('消费时有效且未分配的本机积分不足，整笔保留待核对')
  const log: DebitLog = {
    key,
    requestId: row.requestId,
    provider: row.provider,
    model: row.model,
    accountId,
    at: row.at,
    postedAt: Date.now(),
    amount: row.credits as number,
    parts,
    method: approved ? 'confirmed' : 'receipt',
  }
  const creditBatches = before.map((b) => {
    const part = parts.find((p) => p.batchId === b.id)
    if (!part) return b
    const left = (micros((b as CreditBatch & { remaining?: number }).remaining ?? b.amount) as number) - (micros(part.amount) as number)
    return { ...b, remaining: left / SCALE }
  })
  const updated: VaultItem = { ...acct, creditBatches, debits: [log, ...(acct.debits ?? [])] } as VaultItem
  return { ok: true, log, items: items.map((a) => (a === acct ? updated : a)) }
}

/** 批量自动入账：只处理「有账号、有积分单位、未失败未冲突」的回执。 */
export function autoPost(items: VaultItem[], records: Receipt[]): { items: VaultItem[]; posted: DebitLog[] } {
  let next = items
  const posted: DebitLog[] = []
  for (const r of [...records].sort((a, b) => a.at - b.at)) {
    if (r.creditUnit !== 'credit' || !r.accountId || r.failed || r.conflict) continue
    const result = debit(next, r, r.accountId)
    if (result.ok) {
      next = result.items
      posted.push(result.log)
    }
  }
  return { items: next, posted }
}

export interface CalendarRow {
  at: number
  id: string
  accountId: string
  nickname: string
  provider: string
  amount: number
  estimated: boolean
}

export interface CalendarDay {
  day: string
  rows: CalendarRow[]
  total: number
}

export function calendar(items: VaultItem[], now = Date.now()): CalendarDay[] {
  const days = new Map<string, CalendarDay>()
  for (const account of items) {
    for (const b of batches(account, now)) {
      if (b.expired || !b.expireAt) continue
      const d = new Date(b.expireAt)
      const k = [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')
      if (!days.has(k)) days.set(k, { day: k, rows: [], total: 0 })
      const group = days.get(k) as CalendarDay
      const estimated = (b as CreditBatch & { expirySource?: string }).expirySource !== 'upstream'
      group.rows.push({
        at: b.expireAt,
        id: b.id,
        accountId: account.id,
        nickname: account.nickname,
        provider: account.provider,
        amount: b.amount,
        estimated,
      })
      group.total = ((micros(group.total) as number) + (micros(b.amount) as number)) / SCALE
    }
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day))
}

export type BalanceState =
  | '已核对'
  | '已核对为零'
  | '备份快照'
  | '待核验'
  | '超过时效'
  | '数据不完整'
  | '需重新登录'
  | '查询失败'
  | '未查询'
  | '无余额接口'
  | '未配置'
  | '已停用'

export function classify(account: VaultItem, canRead: boolean, enabled = true, now = Date.now()): BalanceState {
  const b = account.balance as BalanceSnapshot | undefined
  if (!enabled || account.enabled === false) return '已停用'
  if (account.broken) return '需重新登录'
  if (!canRead) return '无余额接口'
  if (account.kind === 'draft' || account.kind === 'anonymous') return '未配置'
  if (!b) return '未查询'
  if (b.status === 'imported') return '备份快照'
  if (b.status === 'unknown') return '待核验'
  if (b.status === 'fail')
    return /(?:HTTP\s*(401|403)\b|登录已过期|凭据被拒绝|令牌被拒绝)/i.test(b.message || '') ? '需重新登录' : '查询失败'
  if (b.status !== 'ok' || !Number.isFinite(b.amount as number) || (b.amount as number) < 0 || !['token', 'credit'].includes(String(b.unit)))
    return '数据不完整'
  if (!Number.isFinite(b.at) || b.at <= 0 || now - b.at > 86400000 || b.at > now + 60000) return '超过时效'
  return (b.amount as number) === 0 ? '已核对为零' : '已核对'
}

export interface OverviewRow {
  account: VaultItem
  state: BalanceState
}

export interface Overview {
  rows: OverviewRow[]
  eligible: number
  good: number
  latest: number
  retry: string[]
}

export function overview(
  items: VaultItem[],
  support: (provider: string) => boolean,
  enabled: (provider: string) => boolean,
  now = Date.now(),
): Overview {
  const rows: OverviewRow[] = items.map((account) => ({
    account,
    state: classify(account, support(account.provider), enabled(account.provider), now),
  }))
  const eligible = rows.filter((x) => !['已停用', '无余额接口', '未配置'].includes(x.state))
  const good = eligible.filter((x) => x.state.startsWith('已核对'))
  return {
    rows,
    eligible: eligible.length,
    good: good.length,
    latest: good.reduce((n, x) => Math.max(n, (x.account.balance?.at ?? 0) as number), 0),
    retry: eligible.filter((x) => !x.state.startsWith('已核对') && x.state !== '需重新登录').map((x) => x.account.id),
  }
}

/** 只导出固定分类和计数：不含账号名、备注、模型、URL、原始响应。 */
export function diagnostic(
  items: VaultItem[],
  allowed: Set<string>,
  support: (provider: string) => boolean,
  enabled: (provider: string) => boolean,
  now = Date.now(),
): string {
  const counts = new Map<string, { provider: string; state: BalanceState; http: string | null; count: number }>()
  for (const account of items) {
    const provider = allowed.has(account.provider) ? account.provider : 'other'
    const state = classify(account, support(account.provider), enabled(account.provider), now)
    const code = String(account.balance?.message ?? '').match(/HTTP\s*([1-5]\d\d)\b/)?.[1] ?? null
    const key = JSON.stringify([provider, state, code])
    if (!counts.has(key)) counts.set(key, { provider, state, http: code, count: 0 })
    ;(counts.get(key) as { count: number }).count += 1
  }
  return JSON.stringify(
    { version: '3.4.1-source', createdAt: new Date(now).toISOString(), counts: [...counts.values()] },
    null,
    2,
  )
}

export function homeNotice(items: VaultItem[], now: number): string {
  const rows = calendar(items, now)
    .flatMap((d) => d.rows)
    .filter((b) => b.at - now <= 604800000)
  if (!rows.length) return '余额、扣减与到期日历 ›'
  let micro = 0
  let exact = true
  for (const r of rows) {
    const m = micros(r.amount)
    if (m == null) exact = false
    else micro += m
  }
  if (!exact) return `7 天内到期 ${rows.length} 笔，金额见对账页 ›`
  return '7 天内到期约 ' + (micro / SCALE).toLocaleString(undefined, { maximumFractionDigits: 6 }) + ' 分 ›'
}

/** 本机账本与网关账本混在一起、又缺共同编号（或回执冲突）时，合计不可信。 */
export function ambiguous(rows: Receipt[]): boolean {
  const local = rows.filter((x) => x.source === 'chat' && !x.native)
  const gw = rows.filter((x) => x.native)
  return (
    rows.some((x) => x.conflict) ||
    (local.length > 0 &&
      gw.length > 0 &&
      (local.some((x) => !receiptKey(x)) || gw.some((x) => !receiptKey(x)) || gw.some((x) => x.traceVersion !== 1)))
  )
}
