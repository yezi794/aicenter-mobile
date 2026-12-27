/**
 * 账号积分池（按到期时间管理）：**积分不够时先用临期积分**。
 *
 * 每个账号（保险箱条目）下面挂若干「积分批次」：{amount, expireAt}。
 * 消费 / 核销时永远按 expireAt 升序扣（FEFO，先到期先用），过期批次自动作废。
 * 选账号时同样优先选「临期积分快到期」的账号，避免浪费。
 */
import { loadVault, updateVaultItem, vaultItems, type CreditBatch, type VaultItem } from './vault'
import { batches as fefoBatches, micros } from './ac/finance'

export interface PoolBatch extends CreditBatch {
  expired: boolean
  daysLeft: number
}

export interface PoolSummary {
  total: number
  expiringSoon: number
  batches: PoolBatch[]
}

export function isBatchActive(b: CreditBatch, now = Date.now()): boolean {
  return b.amount > 0 && (b.expireAt === 0 || b.expireAt > now)
}

/**
 * 某账号的积分池：有效批次按到期时间升序（永不过期排最后）。
 *
 * 口径统一交给 `ac/finance.batches()`：`amount` 一律是**剩余可用量**
 * （已被扣过的批次带 `remaining`），浮点表示不了的批次直接剔除，不当 0 也不猜。
 */
export function poolOf(item: VaultItem | undefined, now = Date.now()): PoolBatch[] {
  return fefoBatches(item, now) as unknown as PoolBatch[]
}

export function poolSummary(item: VaultItem | undefined, now = Date.now()): PoolSummary {
  const batches = poolOf(item, now)
  const active = batches.filter((b) => !b.expired)
  const total = active.reduce((s, b) => s + b.amount, 0)
  const expiringSoon = active.filter((b) => b.daysLeft <= 7).reduce((s, b) => s + b.amount, 0)
  return { total, expiringSoon, batches }
}

export function providerPoolTotal(provider: string, now = Date.now()): number {
  return vaultItems.value
    .filter((x) => x.provider === provider)
    .reduce((sum, x) => sum + poolSummary(x, now).total, 0)
}

/** 手动往某个账号的积分池里加一笔。 */
export async function addCreditBatch(
  itemId: string,
  input: { amount: number; expireAt: number; source?: string; note?: string },
): Promise<void> {
  await loadVault()
  const item = vaultItems.value.find((x) => x.id === itemId)
  if (!item) throw new Error('账号不存在')
  const batch: CreditBatch = {
    id: `cb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    amount: input.amount,
    expireAt: input.expireAt,
    source: input.source ?? '手动入账',
    createdAt: Date.now(),
    note: input.note,
  }
  await updateVaultItem(itemId, { creditBatches: [...(item.creditBatches ?? []), batch] } as never)
}

export interface ConsumeResult {
  ok: boolean
  used: number
  remaining: number
  /** 从哪些批次扣的（按到期先后）。 */
  consumed: Array<{ batchId: string; amount: number; expireAt: number }>
  message: string
}

/**
 * 消费积分：**先用临期的**（FEFO）。不够就整笔不扣（不留半吊子账），
 * 返回 ok:false 与差多少。
 */
export async function consumeCredits(itemId: string, need: number): Promise<ConsumeResult> {
  await loadVault()
  const item = vaultItems.value.find((x) => x.id === itemId)
  if (!item) return { ok: false, used: 0, remaining: 0, consumed: [], message: '账号不存在' }
  const amount = Math.max(0, Math.floor(need))
  const now = Date.now()
  const batches = poolOf(item, now)
  const available = batches.filter((b) => !b.expired).reduce((s, b) => s + b.amount, 0)
  if (amount === 0) return { ok: true, used: 0, remaining: available, consumed: [], message: '未扣积分' }
  if (available < amount) {
    return {
      ok: false,
      used: 0,
      remaining: available,
      consumed: [],
      message: `积分不够：需要 ${amount}，可用 ${available}（已自动忽略过期批次）`,
    }
  }
  let left = amount
  const consumed: ConsumeResult['consumed'] = []
  const raw = new Map((item.creditBatches ?? []).map((b) => [b.id, { ...b }]))
  for (const b of batches) {
    if (b.expired || left <= 0) continue
    const take = Math.min(b.amount, left)
    const cur = raw.get(b.id)
    if (!cur) continue
    // 有 remaining 就扣 remaining；`amount` 保留入账原值，方便对账。
    const leftMicros = (micros(cur.remaining ?? cur.amount) as number) - (micros(take) as number)
    cur.remaining = leftMicros / 1000000
    consumed.push({ batchId: b.id, amount: take, expireAt: b.expireAt })
    left -= take
  }
  const next = [...raw.values()].filter((b) => (b.remaining ?? b.amount) > 0)
  await updateVaultItem(itemId, { creditBatches: next } as never)
  return {
    ok: true,
    used: amount,
    remaining: available - amount,
    consumed,
    message: `已扣 ${amount} 积分（按临期优先：${consumed.map((c) => (c.expireAt ? fmtDate(c.expireAt) : '永不过期') + ' 的 ' + c.amount).join(' → ')}）`,
  }
}

/** 清掉过期批次（界面可点「清理过期积分」）。 */
export async function pruneExpired(itemId: string): Promise<number> {
  await loadVault()
  const item = vaultItems.value.find((x) => x.id === itemId)
  if (!item) return 0
  const now = Date.now()
  const before = (item.creditBatches ?? []).length
  // 有 `remaining` 就看剩余量（扣过一半的批次 amount 还是原值，不能当成没花）
  const next = (item.creditBatches ?? []).filter(
    (b) => (b.remaining ?? b.amount) > 0 && (b.expireAt === 0 || b.expireAt > now),
  )
  if (next.length !== before) await updateVaultItem(itemId, { creditBatches: next } as never)
  return before - next.length
}

/**
 * 按积分挑账号：在 provider 的账号里，优先选「有足够积分且临期积分最紧迫」的那个；
 * 都不够则回退为「积分最多的」。返回 null 表示该渠道没账号。
 */
export function pickAccountByCredits(provider: string, need: number): VaultItem | null {
  const now = Date.now()
  const pool = vaultItems.value.filter((x) => x.provider === provider)
  if (pool.length === 0) return null
  const scored = pool.map((x) => {
    const s = poolSummary(x, now)
    const soonest = s.batches.find((b) => !b.expired && b.daysLeft <= 7)?.daysLeft ?? Number.POSITIVE_INFINITY
    return { item: x, total: s.total, enough: s.total >= need, soonest }
  })
  scored.sort((a, b) => {
    if (a.enough !== b.enough) return a.enough ? -1 : 1
    if (a.enough) return a.soonest - b.soonest || b.total - a.total
    return b.total - a.total
  })
  return scored[0]?.item ?? null
}

function fmtDate(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
