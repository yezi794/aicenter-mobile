/**
 * 上游 RPC 契约的**类型子集**（照 `dsh-providers-hub` 的 `src/types.ts`、
 * `src/token-ledger.ts`、`src/credits.ts` 落笔，字段名逐字对齐）。
 * 只保留 App 用到的字段；其余字段上游可能下发，这里不声明也不影响运行。
 */

/** `account.list` 的账号条目（ProviderAccountEntry + ProviderAccountStatus 派生字段）。 */
export interface HubAccount {
  id: string
  provider: string
  nickname: string
  enabled: boolean
  credentialRef: string
  createdAt: number
  /** 毫秒时间戳；上游不保证在 Date 可表示范围内，展示前必须判值域。 */
  expiresAt?: number
  refreshable: boolean
  accountName?: string
  phone?: string
  refreshError?: string
  /** 封号首次观测时刻（毫秒）；缺省/0 = 未封。 */
  bannedAt?: number
  modelscopeKeyMask?: string
  qiniuKeyMask?: string
  monkeycodeKeyMask?: string
  baizhiKeyMask?: string
  monkeycodeHasSession?: boolean
  baizhiHasSession?: boolean
  qoderWebSession?: boolean
}

/** `provider.status` 单渠道汇总。 */
export interface ProviderStatus {
  models: { total: number; disabled: number }
  accounts: { total: number; enabled: number }
  closed: boolean
  verifyFailed?: string
}

/** `credits.status` 里的单账号签到状态。 */
export interface CheckinStatus {
  active: boolean
  todayCheckedIn: boolean
  streakDays: number
  dailyCredit: number
  todayCredit: number
  isStreakDay: boolean
  totalCredits: number
  activityName: string
  themeName: string
  endTime: string
  actionRequired?: boolean
}

export interface CheckinAccountStatus {
  accountId: string
  nickname: string
  status: CheckinStatus | null
}

/** `credits.claimAll` 的逐账号结果（联合类型，按 kind 分派）。 */
export type ClaimOutcome =
  | { kind: 'claimed'; credit: number; streakDays: number; isStreakDay: boolean; unit?: 'token' | 'credit' }
  | { kind: 'already-claimed'; message: string }
  | { kind: 'inactive'; message: string; actionRequired?: boolean }
  | { kind: 'failed'; code: number; message: string }

export interface ClaimAccountResult {
  accountId: string
  nickname: string
  outcome: ClaimOutcome
}

export interface ClaimSummary {
  claimed: number
  totalCredit: number
  alreadyClaimed: number
  inactive: number
  failed: number
  coversToday: number
  totalByUnit: { credit: number; token: number }
}

export interface ClaimAllResponse {
  results: ClaimAccountResult[]
  summary: ClaimSummary
}

/** Token 账本明细。 */
export interface LedgerEntry {
  ts: number
  channel: 'direct' | 'gateway'
  provider: string
  model: string
  accountId?: string
  usageReported: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  error?: string
}

/** 模型维度聚合行；`totals` 是去掉 `model` 的同款。 */
export interface LedgerModelRow {
  model: string
  requests: number
  reportedRequests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  errors: number
  avgTtftMs?: number
  avgTps?: number
  p50Tps?: number
  p90Tps?: number
}

export type LedgerTotals = Omit<LedgerModelRow, 'model'>

export interface LedgerProviderRow extends LedgerTotals {
  provider: string
  accounts?: unknown[]
  models: LedgerModelRow[]
}

export interface LedgerChannelRow {
  channel: 'direct' | 'gateway'
  providers: LedgerProviderRow[]
  totals: LedgerTotals
}

export interface TokenLedgerSnapshot {
  channels: LedgerChannelRow[]
  totals: LedgerTotals
  entries: LedgerEntry[]
}

export interface LedgerHistoryDay {
  day: string
  channels: LedgerChannelRow[]
  totals: LedgerTotals
}

/** `backup.export` / `backup.import`。 */
export interface BackupExportResponse {
  payload: unknown
  warnings: string[]
}

export interface BackupImportResponse {
  credentialsImported: number
  accountsImported: number
  accountsSkipped: string[]
  skipped: string[]
  expiredAccounts: number
  missingCredentialAccounts: number
}

export type BackupImportMode = 'replace' | 'merge'
