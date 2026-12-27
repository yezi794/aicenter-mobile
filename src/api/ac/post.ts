/**
 * 把「用量回执」变成「积分扣减」的唯一入口（离线，只动本机账本）。
 *
 * - `acPost(rows)`：批量自动入账，只认「有账号 + 单位是积分 + 未失败未冲突」的回执；
 * - `acPost(rows, accountId)`：用户在「对账与提醒」里人工指认了账号，走 approved 通道；
 * - 所有写入排队串行（`acQueue`），并和备份恢复互斥（`acOp`），避免一边恢复一边记账。
 *
 * 返回「实际记了几笔」：0 表示这批都被跳过（重复、缺号、单位不对…），不是出错。
 */
import { Preferences } from '@capacitor/preferences'
import { applyVaultItems, vaultItems } from '../vault'
import { autoPost, debit, receiptKey, type Receipt } from './finance'
import { restoring } from './recovery'

let busy = 0
let queue: Promise<unknown> = Promise.resolve()

export function acWorking(): boolean {
  return busy > 0 || restoring
}

/** 包住会改本机数据的操作：恢复期间禁止并发，其它写操作互相排队。 */
export async function acOp<T>(fn: () => Promise<T>): Promise<T> {
  if (restoring) throw new Error('备份操作中，请稍候')
  busy += 1
  try {
    return await fn()
  } finally {
    busy -= 1
  }
}

/** 备份恢复前的等待：签到、对账、查余额都跑完才允许动数据。 */
export async function acReady(): Promise<void> {
  if (busy) throw new Error('请等待签到、对账或查余额完成')
  await queue.catch(() => undefined)
}

async function flush(records: Receipt[], accountId?: string): Promise<number> {
  if (!records.length) return 0
  const prev = vaultItems.value
  if (accountId) {
    const one = debit(prev, records[0], accountId, true)
    if (!one.ok) return 0
    await applyVaultItems(one.items)
    return 1
  }
  const batch = autoPost(prev, records)
  if (!batch.posted.length) return 0
  await applyVaultItems(batch.items)
  return batch.posted.length
}

export function acPost(records: Receipt[], accountId?: string): Promise<number> {
  const job = queue.then(() => acOp(() => flush(records, accountId)))
  queue = job.catch(() => undefined)
  return job
}

/** 这笔回执是否已经入过账（对账页用来筛「待核对」）。 */
export function isPosted(row: Receipt): boolean {
  const key = receiptKey(row)
  if (!key) return false
  return vaultItems.value.some((a) => (a.debits ?? []).some((d) => d.key === key))
}

/** 读一次 Preferences（只读，用来判断渠道启停这类轻配置）。 */
export async function readPref(key: string): Promise<string | null> {
  return (await Preferences.get({ key })).value
}
