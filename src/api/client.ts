/**
 * RPC 客户端（单机版）。
 *
 * 历史上这里是 Remote API 的 fetch + Bearer 信封；融合后**不再有电脑 Hub**，
 * 所有调用直接进 `local-hub.localDispatch`（本机内存路由 + KeyStore 保险箱）。
 * 保留 `rpc<T>(method,payload)` 签名与 ApiError，是为了让 hub.ts / login.ts /
 * 各页面一行都不用改。
 */
import { Preferences } from '@capacitor/preferences'
import { shallowRef } from 'vue'
import { localDispatch } from './local-hub'

const KEY_BASE_URL = 'hub.baseUrl'
const KEY_API_KEY = 'hub.apiKey'

export class ApiError extends Error {
  readonly code: string
  readonly details: unknown

  constructor(message: string, code = 'request-failed', details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.details = details
  }
}

/** 单机版不存在「未配置 Hub」，保留函数仅为兼容旧页面分支。 */
export function isNoConfigError(_e: unknown): boolean {
  return false
}

export interface HubConfig {
  baseUrl: string
  apiKey: string
}

let config: HubConfig = { baseUrl: '', apiKey: '' }

/** 单机版恒为 true（没有连接地址这一步）。 */
export const hubConfigured = shallowRef(true)
/** 兼容旧引用：不再有离线浏览模式。 */
export const offlineMode = shallowRef(false)

export function normalizeBaseUrl(input: string): string {
  let s = String(input ?? '').trim()
  if (!s) return ''
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`
  s = s.replace(/\/+$/, '')
  s = s.replace(/\/api$/i, '')
  return s
}

export function getHubConfig(): HubConfig {
  return { ...config }
}

/** 单机版语义：本机引擎始终可用。 */
export function hasHubConfig(): boolean {
  return true
}

/** 单机版永远允许进主界面（首屏不弹连接电脑地址）。 */
export function canEnterApp(): boolean {
  return true
}

export async function setHubConfig(next: HubConfig): Promise<void> {
  config = {
    baseUrl: normalizeBaseUrl(next.baseUrl),
    apiKey: String(next.apiKey ?? '').trim(),
  }
  await Preferences.set({ key: KEY_BASE_URL, value: config.baseUrl })
  await Preferences.set({ key: KEY_API_KEY, value: config.apiKey })
}

export async function loadHubConfig(): Promise<HubConfig> {
  const [b, k] = await Promise.all([
    Preferences.get({ key: KEY_BASE_URL }),
    Preferences.get({ key: KEY_API_KEY }),
  ])
  config = { baseUrl: normalizeBaseUrl(b.value ?? ''), apiKey: (k.value ?? '').trim() }
  return getHubConfig()
}

export async function clearHubConfig(): Promise<void> {
  config = { baseUrl: '', apiKey: '' }
  await Preferences.remove({ key: KEY_BASE_URL })
  await Preferences.remove({ key: KEY_API_KEY })
}

/** 兼容旧「先跳过」调用：单机版直接 no-op。 */
export async function enterOfflineMode(): Promise<void> {
  offlineMode.value = false
}

export interface RpcOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * 发起一次 RPC —— 本机分发，不发网络请求。
 * 保留 timeout/AbortSignal 形态：慢适配器未来可被 signal 取消。
 */
export async function rpc<T = unknown>(
  method: string,
  payload: Record<string, unknown> = {},
  _options: RpcOptions = {},
): Promise<T> {
  try {
    return (await localDispatch(method, payload)) as T
  } catch (e) {
    if (e instanceof ApiError) throw e
    const anyErr = e as { code?: string; message?: string; details?: unknown }
    throw new ApiError(
      anyErr?.message || (e instanceof Error ? e.message : String(e)),
      anyErr?.code || 'local-error',
      anyErr?.details,
    )
  }
}

export interface PingResult {
  ok: boolean
  latencyMs: number
}

/** 本机探活：永远成功，延迟记本机分发耗时。 */
export async function ping(): Promise<PingResult> {
  const started = Date.now()
  await rpc('provider.status', { providers: [] })
  return { ok: true, latencyMs: Date.now() - started }
}
