/**
 * 保活与「到点补签」（P4，裁剪版）。
 *
 * 只做三件事，和参考项目的「裁剪后用」一致：
 * 1. **每日闹钟**：到点叫醒（有精确闹钟权限就精确，没有就降级 `setAndAllowWhileIdle`）；
 * 2. **前台守护**（可选）：一条常驻通知 + CPU 锁，让唤醒后的补签能跑完；
 * 3. **看门狗补签**：进程被杀时闹钟只发通知；用户点开进来，App 启动时自己补上今天的。
 *
 * 刻意不做：厂商白名单强弹、后台偷偷跑 WebView、浏览器里伪造签到成功。
 */
import { Capacitor, registerPlugin, type Plugin } from '@capacitor/core'
import { Preferences } from '@capacitor/preferences'
import { loadVault, runVaultCheckin, canCheckinLocally, checkedInToday } from './vault'
import { ApiError } from './client'

export interface KeepAliveStatus {
  enabled: boolean
  hour: number
  minute: number
  guard: boolean
  /** 上次闹钟响的时间戳（0 = 没响过）。 */
  lastAlarmAt: number
  /** 上次真正跑完补签的时间戳。 */
  lastRunAt: number
  /** 下一次触发时间戳（0 = 没开）。 */
  nextAt: number
  batteryIgnored: boolean
  exactAllowed: boolean
}

interface KeepAlivePlugin extends Plugin {
  status(): Promise<KeepAliveStatus>
  configure(options: {
    enabled: boolean
    hour: number
    minute: number
    guard: boolean
  }): Promise<KeepAliveStatus>
  reportRun(): Promise<KeepAliveStatus>
  openBatterySettings(): Promise<KeepAliveStatus>
}

const Native = Capacitor.isNativePlatform()
  ? registerPlugin<KeepAlivePlugin>('KeepAlive')
  : null

function ensureNative(): void {
  if (!Native) throw new ApiError('保活只在 Android 版可用', 'not-native')
}

export async function keepAliveStatus(): Promise<KeepAliveStatus> {
  ensureNative()
  return Native!.status()
}

export async function configureKeepAlive(options: {
  enabled: boolean
  hour: number
  minute: number
  guard: boolean
}): Promise<KeepAliveStatus> {
  ensureNative()
  return Native!.configure(options)
}

export async function openBatterySettings(): Promise<KeepAliveStatus> {
  ensureNative()
  return Native!.openBatterySettings()
}

/* ---------------- 补签本身 ---------------- */

const KEY_LAST_DAY = 'keepalive.lastDay'
const KEY_RESULT = 'keepalive.lastResult'

export interface CatchUpResult {
  ran: boolean
  checked: number
  claimed: number
  failed: number
  message: string
  at: number
  /** 本次实际新入本机积分池的积分数（按入池结果计，不用文案猜）。 */
  addedCredits?: number
  /** 本次仍失败的账号 id：未写当天完成标记，供「重试失败账号」入口和后续自动补签重试。 */
  failedIds?: string[]
}

function todayKey(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export async function lastCatchUp(): Promise<CatchUpResult | null> {
  try {
    const { value } = await Preferences.get({ key: KEY_RESULT })
    if (!value) return null
    return JSON.parse(value) as CatchUpResult
  } catch {
    return null
  }
}

/** 与手动批量签到完全一致的补签目标口径：本机可签 + 未停用 + 今日尚未签成。 */
function eligibleForCatchUp(it: { provider: string; secret: string; kind: string; enabled?: boolean; lastCheckin?: { day: string; status: string } }): boolean {
  return canCheckinLocally(it as never) && it.enabled !== false && !checkedInToday(it as never)
}

/** 单飞句柄：闹钟、看门狗、启动、手动「立即补签」全部共享同一个进行中任务，绝不并发重跑适配器。 */
let catchUpInFlight: Promise<CatchUpResult> | null = null

async function saveCatchUpResult(r: CatchUpResult, markDayDone: boolean): Promise<void> {
  if (markDayDone) await Preferences.set({ key: KEY_LAST_DAY, value: todayKey() })
  await Preferences.set({ key: KEY_RESULT, value: JSON.stringify(r) })
}

async function executeCatchUp(opts: { force: boolean; onlyIds?: string[] }): Promise<CatchUpResult> {
  const { value: lastDay } = await Preferences.get({ key: KEY_LAST_DAY })
  if (!opts.force && !opts.onlyIds && lastDay === todayKey()) {
    const prev = await lastCatchUp()
    return prev ?? { ran: false, checked: 0, claimed: 0, failed: 0, message: '今天已经补过了', at: 0 }
  }

  const current = await loadVault()
  let items = current.filter((it) => eligibleForCatchUp(it))
  if (opts.onlyIds) {
    const only = new Set(opts.onlyIds)
    items = items.filter((it) => only.has(it.id))
  }

  if (items.length === 0) {
    // 有可用可签账号但今日都已签 → 今日可视为已完成；连可用账号都没有则不写当天标记（避免挡住当天稍后新增的账号）
    const hasSignable = current.some((it) => canCheckinLocally(it) && it.enabled !== false)
    const allSigned = hasSignable && current.filter((it) => canCheckinLocally(it) && it.enabled !== false).every((it) => checkedInToday(it))
    const empty: CatchUpResult = {
      ran: true,
      checked: 0,
      claimed: 0,
      failed: 0,
      addedCredits: 0,
      failedIds: [],
      message: opts.onlyIds ? '上次的失败项今日均已签到，无需再补' : hasSignable ? '待补账号今日均已签到' : '保险箱里还没有未停用、能本机签到的账号',
      at: Date.now(),
    }
    await saveCatchUpResult(empty, allSigned || !!opts.onlyIds)
    return empty
  }

  let claimed = 0
  let already = 0
  let failed = 0
  let skipped = 0
  let addedCredits = 0
  const failedIds: string[] = []
  const notes: string[] = []
  for (const item of items) {
    // 每个账号发请求前重新核对当前库状态：中途被停用、删除或已在别处签过的直接跳过
    const latest = (await loadVault()).find((x) => x.id === item.id)
    if (!latest || latest.enabled === false || !canCheckinLocally(latest) || checkedInToday(latest)) {
      skipped += 1
      continue
    }
    try {
      const r = await runVaultCheckin(item.id)
      addedCredits += r.addedCredits ?? 0
      if (r.status === 'success') claimed += 1
      else if (r.status === 'already') already += 1
      else {
        failed += 1
        failedIds.push(item.id)
        notes.push(`${latest.nickname || latest.provider}：${r.message}`)
      }
    } catch (e) {
      failed += 1
      failedIds.push(item.id)
      notes.push(`${item.nickname || item.provider}：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const result: CatchUpResult = {
    ran: true,
    checked: items.length,
    claimed,
    failed,
    addedCredits,
    failedIds,
    message:
      failed === 0
        ? `补签完成：${claimed} 个到账，${already + skipped} 个已签/跳过${addedCredits > 0 ? `，本次入池 +${addedCredits} 分` : ''}`
        : `补签结果：${claimed} 个到账，${failed} 个失败（未标当天完成，可重试${notes.slice(0, 2).length ? '：' + notes.slice(0, 2).join('；') : ''}）`,
    at: Date.now(),
  }
  // 只有全部目标成功/已签（failed === 0）才写当天完成标记；有失败保留重试入口
  await saveCatchUpResult(result, failed === 0)
  if (failed === 0) {
    try {
      await Native?.reportRun()
    } catch {
      /* 状态回写失败不影响补签结果 */
    }
  }
  return result
}

function singleFlight(opts: { force: boolean; onlyIds?: string[] }): Promise<CatchUpResult> {
  if (catchUpInFlight) return catchUpInFlight
  const p = executeCatchUp(opts).finally(() => {
    if (catchUpInFlight === p) catchUpInFlight = null
  })
  catchUpInFlight = p
  return p
}

/**
 * 跑一次补签：只跑未停用且今日未签的本机可签账号；所有入口共用一个单飞实例。
 * 手动调用可传 `force = true` 忽略「当天已完成」快捷短路（内部仍会跳过今日已签账号）。
 */
export async function catchUpCheckin(force = false): Promise<CatchUpResult> {
  return singleFlight({ force })
}

/** 重试上次补签失败的账号（只跑上次失败且目前仍未签成的账号）。 */
export async function retryFailedCatchUp(): Promise<CatchUpResult> {
  const prev = await lastCatchUp()
  if (!prev?.failedIds?.length) return catchUpCheckin(true)
  return singleFlight({ force: true, onlyIds: prev.failedIds })
}

export function installSchedulerHooks(onResult?: (r: CatchUpResult) => void): void {
  ;(window as unknown as { __aicenterScheduledTick?: (from?: string) => string })
    .__aicenterScheduledTick = () => {
      // 闹钟与看门狗回调统一走单飞入口，不允许 `from === 'alarm'` 绕过单飞去直调
      void catchUpCheckin().then((r) => onResult?.(r)).catch(() => undefined)
      return '1'
    }
}

/** App 启动时的看门狗：开了保活、今天没补、且已经过了设定时间，就补一次。 */
export async function watchdogCatchUp(): Promise<CatchUpResult | null> {
  try {
    const st = await keepAliveStatus()
    if (!st.enabled) return null
    const now = new Date()
    const due = new Date()
    due.setHours(st.hour, st.minute, 0, 0)
    if (now.getTime() < due.getTime()) return null
    const { value: lastDay } = await Preferences.get({ key: KEY_LAST_DAY })
    if (lastDay === todayKey()) return null
    return await catchUpCheckin()
  } catch {
    return null
  }
}
