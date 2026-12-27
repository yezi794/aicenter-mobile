/**
 * 登录链路（`account.create` / `login.*` / `account.submitCallback`）。
 *
 * ⚠️ 全 App 最重要的一条判据（上游 Gitee issue IKLI7J 的事故）：
 * **先判 `success === false`，再判 `done`**。只判 `done` 会让任何登录失败
 * 静默转圈 5 分钟。
 */
import { rpc } from './client'

export interface CreateAccountArgs {
  provider: string
  /** 仅豆包（'cookie'）/ 超级麦吉（'browser' | 'local-browser' | 'magpie-import'）。 */
  mode?: 'cookie' | 'browser' | 'local-browser' | 'magpie-import'
  /** 仅 `mode: 'cookie'`（豆包）。 */
  cookie?: string
  /** 仅 Loomy 的短信主路径。 */
  phone?: string
  /** 仅超级麦吉：一次性登录用，绝不落盘。 */
  password?: string
  /** 仅 zcode：'bigmodel'（国内）| 'zai'（国际）。 */
  zcodeProvider?: 'bigmodel' | 'zai'
  /** 仅 accio：'cn' | 'global'，选错登录页打不开。 */
  accioRegion?: 'cn' | 'global'
  /** 仅 astudio：'local'（本机导入）| 'web'（打开认证页）。 */
  astudioLoginMethod?: 'local' | 'web'
  /** 仅 autoclaw / autoclawintl：'local'（一键导入）| 'sms'（手机验证）。 */
  autoclawMode?: 'local' | 'sms'
  /** 仅 gemini：登录必须过墙。 */
  geminiProxy?: string
  /** 仅 qoder。 */
  qoderProxy?: string
  /** 仅 minimaxintl。 */
  minimaxIntlProxy?: string
  /** 仅 marvis：'1' = QQ，'2' = 微信。 */
  marvisLoginType?: '1' | '2'
  /** 仅 marvis：「从 magpie 凭据文件导入」的那条路径。 */
  magpieCredential?: string
}

export interface CreateAccountResult {
  accountId: string
  /** `loginMode === 'sms'` 时为空串。 */
  loginUrl: string
  loginMode?: 'url' | 'sms'
  reused?: boolean
  /** MiniMax：保证需要重新登录的授权链接。 */
  forcedLoginUrl?: string
  /** MiniMax：先开它登出网页版会话。 */
  logoutUrl?: string
}

export interface PollResult {
  done: boolean
  success?: boolean
  error?: string
}

export function createAccount(args: CreateAccountArgs): Promise<CreateAccountResult> {
  return rpc<CreateAccountResult>('account.create', { ...args }, { timeoutMs: 90_000 })
}

export function pollLogin(accountId: string, provider: string): Promise<PollResult> {
  return rpc<PollResult>('login.poll', { accountId, provider }, { timeoutMs: 30_000 })
}

export interface SendSmsResult {
  msgid: string
}

export function sendSms(accountId: string, provider: string, phone: string): Promise<SendSmsResult> {
  return rpc<SendSmsResult>('login.sendSms', { accountId, provider, phone }, { timeoutMs: 60_000 })
}

export interface SubmitSmsResult {
  done: boolean
  error?: string
}

export function submitSms(accountId: string, provider: string, code: string): Promise<SubmitSmsResult> {
  return rpc<SubmitSmsResult>('login.submitSms', { accountId, provider, code }, { timeoutMs: 60_000 })
}

/**
 * 手动提交回调链接（两条路，字段名不同 —— 别混）。
 *
 * - `login.submitCallback`：宿主把整条 URL 盲发给本机回调服务器（多数渠道）。
 *   上游只读 **`url`**（`RpcLoginSubmitCallbackRequest { url }`），
 *   传 `callbackUrl` 会回「回调地址为空」。
 * - `account.submitCallback`：codearts / trae 的专用解析器，读 `accountId` + `callbackUrl`，
 *   靠 `pendingManualCallbacks` 找这轮登录。
 */
export function submitLoginCallback(url: string): Promise<void> {
  return rpc<unknown>('login.submitCallback', { url }, { timeoutMs: 30_000 }).then(() => undefined)
}

/** 兼容旧调用：只有 codearts / trae 才该走这条。 */
export function submitCallback(accountId: string, callbackUrl: string): Promise<void> {
  return submitAccountCallback(accountId, callbackUrl)
}

export function submitAccountCallback(accountId: string, callbackUrl: string): Promise<void> {
  return rpc<unknown>('account.submitCallback', { accountId, callbackUrl }, { timeoutMs: 30_000 }).then(
    () => undefined,
  )
}

export interface WatchOptions {
  /** 首次间隔（默认 2s，逐次 ×1.5，封顶 15s）。 */
  intervalMs?: number
  maxIntervalMs?: number
  /** 总上限（默认 5 分钟，与上游客户端一致）。 */
  maxMs?: number
  onUpdate?: (state: PollResult) => void
  onFinished?: (state: PollResult) => void
  /** 网络层错误（不改判为失败，继续重试）。 */
  onRetry?: (error: unknown, attempt: number) => void
}

/**
 * 轮询登录终态，返回取消函数。
 * 判据：`success === false` → 立即终态失败；`done === true` → 终态；其余继续。
 */
export function watchLogin(accountId: string, provider: string, options: WatchOptions = {}): () => void {
  const maxMs = options.maxMs ?? 5 * 60_000
  const startAt = Date.now()
  let delay = options.intervalMs ?? 2000
  const maxDelay = options.maxIntervalMs ?? 15_000
  let cancelled = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const finish = (state: PollResult) => {
    if (cancelled) return
    cancelled = true
    options.onFinished?.(state)
  }

  const tick = async () => {
    if (cancelled) return
    if (Date.now() - startAt > maxMs) {
      finish({ done: true, success: false, error: '等待超时（5 分钟），请重新发起登录' })
      return
    }
    try {
      const state = await pollLogin(accountId, provider)
      if (cancelled) return
      options.onUpdate?.(state)
      // ⚠️ 顺序不能反：先判失败，再判 done。
      if (state.success === false) {
        finish(state)
        return
      }
      if (state.done) {
        finish(state)
        return
      }
    } catch (e) {
      if (cancelled) return
      options.onRetry?.(e, 0)
    }
    delay = Math.min(Math.round(delay * 1.5), maxDelay)
    timer = setTimeout(tick, delay)
  }

  timer = setTimeout(tick, delay)

  return () => {
    cancelled = true
    if (timer) clearTimeout(timer)
  }
}
