/**
 * 账号池 / 渠道状态 / 签到 / Token 账本 / 备份 的 RPC 封装。
 * 方法名与载荷字段名逐字对齐上游 `src/jet-hub-rpc.ts` 的 switch 分支。
 */
import { rpc } from './client'
import type {
  BackupExportResponse,
  BackupImportMode,
  BackupImportResponse,
  CheckinAccountStatus,
  ClaimAllResponse,
  HubAccount,
  LedgerHistoryDay,
  LedgerTotals,
  ProviderStatus,
  TokenLedgerSnapshot,
} from './types'

/** 账号池：某渠道的全部账号。 */
export function listAccounts(provider: string): Promise<HubAccount[]> {
  return rpc<{ accounts: HubAccount[] }>('account.list', { provider }, { timeoutMs: 30_000 }).then(
    (r) => r.accounts ?? [],
  )
}

export function updateAccount(
  accountId: string,
  patch: { nickname?: string; enabled?: boolean },
): Promise<void> {
  return rpc<unknown>('account.update', { accountId, patch }).then(() => undefined)
}

export function deleteAccount(accountId: string): Promise<void> {
  return rpc<unknown>('account.delete', { accountId }).then(() => undefined)
}

/** 续期（静默刷新凭据）。失败只会走 `ok:false`，不会回 `{success:false}`。 */
export function refreshAccount(accountId: string): Promise<void> {
  return rpc<{ success: boolean }>('account.refresh', { accountId }, { timeoutMs: 90_000 }).then(
    () => undefined,
  )
}

export interface TestAccountResult {
  ok: boolean
  modelId?: string
  message?: string
  resetTimeMs?: number
}

export function testAccount(accountId: string): Promise<TestAccountResult> {
  return rpc<TestAccountResult>('account.test', { accountId }, { timeoutMs: 120_000 })
}

/** 多渠道汇总状态：一次请求拿全部（渠道数、启用数、是否整渠道关闭）。 */
export function providerStatuses(providers: string[]): Promise<Record<string, ProviderStatus>> {
  return rpc<{ statuses: Record<string, ProviderStatus> }>(
    'provider.status',
    { providers },
    { timeoutMs: 60_000 },
  ).then((r) => r.statuses ?? {})
}

export function setProviderEnabled(provider: string, enabled: boolean): Promise<void> {
  return rpc<unknown>('provider.setEnabled', { provider, enabled }, { timeoutMs: 60_000 }).then(
    () => undefined,
  )
}

/** 逐账号签到状态（会真打上游，逐个查，慢）。 */
export function creditsStatus(provider: string): Promise<CheckinAccountStatus[]> {
  return rpc<{ accounts: CheckinAccountStatus[] }>(
    'credits.status',
    { provider },
    { timeoutMs: 120_000 },
  ).then((r) => r.accounts ?? [])
}

export interface ClaimOptions {
  /** CodeBuddy 中国版专有：是否顺带跑成长中心任务（默认 false，单账号 90~270s）。 */
  runTasks?: boolean
  budgetMs?: number
}

/**
 * 一键领取。
 * ⚠️ 上游整条链路是全串行 + 每账号打真上游，所以超时给到 5 分钟以上。
 */
export function claimAll(provider: string, options: ClaimOptions = {}): Promise<ClaimAllResponse> {
  const payload: Record<string, unknown> = { provider }
  if (options.runTasks !== undefined) payload.runTasks = options.runTasks
  if (options.budgetMs !== undefined) payload.budgetMs = options.budgetMs
  return rpc<ClaimAllResponse>('credits.claimAll', payload, { timeoutMs: 600_000 })
}

export function tokenLedger(limit?: number): Promise<TokenLedgerSnapshot> {
  const payload: Record<string, unknown> = {}
  if (limit !== undefined) payload.limit = limit
  return rpc<{ snapshot: TokenLedgerSnapshot }>('usage.tokenLedger', payload).then((r) => r.snapshot)
}

export interface LedgerHistory {
  history: LedgerHistoryDay[]
  totals: LedgerTotals
}

export function tokenLedgerHistory(sinceDays?: number): Promise<LedgerHistory> {
  const payload: Record<string, unknown> = {}
  if (sinceDays !== undefined) payload.sinceDays = sinceDays
  return rpc<LedgerHistory>('usage.tokenLedgerHistory', payload)
}

/** 删除某一天的**持久化日聚合**（不动实时明细）。`day` 必须是 YYYY-MM-DD。 */
export function tokenLedgerDeleteDay(day: string): Promise<void> {
  return rpc<{ day: string; deleted: true }>('usage.tokenLedgerDeleteDay', { day }).then(() => undefined)
}

export function backupExport(accountIds?: string[]): Promise<BackupExportResponse> {
  const payload: Record<string, unknown> = {}
  if (accountIds && accountIds.length) payload.accountIds = accountIds
  return rpc<BackupExportResponse>('backup.export', payload, { timeoutMs: 120_000 })
}

export function backupImport(payload: unknown, mode: BackupImportMode): Promise<BackupImportResponse> {
  return rpc<BackupImportResponse>('backup.import', { payload, mode }, { timeoutMs: 120_000 })
}

/**
 * 单渠道自动签到开关（读/写同一个方法：省略 enabled = 读）。
 * 只有 modelscope / zcode / doubao 三家注册了这个端点。
 */
export type AutoCheckinProvider = 'modelscope' | 'zcode' | 'doubao'

export async function getAutoCheckin(provider: AutoCheckinProvider): Promise<boolean> {
  const r = await rpc<{ enabled: boolean }>(`${provider}.autoCheckin`, {})
  return r.enabled === true
}

export async function setAutoCheckin(provider: AutoCheckinProvider, enabled: boolean): Promise<boolean> {
  const r = await rpc<{ enabled: boolean }>(`${provider}.autoCheckin`, { enabled })
  return r.enabled === true
}

/** 全局「每日定时自动签到」状态（usage.autoCheckin）。 */
export interface AutoCheckinState {
  enabled: boolean
  onlyOpenProviders: boolean
  running?: boolean
}

export function getUsageAutoCheckin(): Promise<AutoCheckinState> {
  return rpc<AutoCheckinState>('usage.autoCheckin', {})
}

export function setUsageAutoCheckin(enabled: boolean): Promise<AutoCheckinState> {
  return rpc<AutoCheckinState>('usage.autoCheckin', { enabled }, { timeoutMs: 60_000 })
}
