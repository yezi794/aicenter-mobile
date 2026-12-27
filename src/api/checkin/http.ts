/**
 * 本机签到用的 HTTP 层。
 *
 * ## 为什么不能直接用 `fetch`
 *
 * 这个 App 在手机上跑在 Capacitor 的 WebView 里，页面源的 `Origin` 是
 * `https://localhost`。拿它直接 `fetch('https://api.trae.cn/…')` 会被浏览器的
 * **CORS 拦掉**（这些平台不会给我们发 `Access-Control-Allow-Origin`）。
 *
 * 出路是用 Capacitor 的原生 HTTP（`CapacitorHttp`）：请求由 Java 侧发出，
 * 不经过 WebView 的同源策略，也就没有预检请求。Web 端（`npm run mock` 预览、
 * 冒烟测试）它会自动退回浏览器 fetch —— 那里跨域会失败，是预期的：本机签到
 * 本来就只在真机上有意义。
 *
 * ## 只读 `text`，不解析
 *
 * 各家返回的不一定是 JSON（风控页会直接回 HTML）。把解析交给适配器，
 * 让它们按 HTTP 状态码先判、再判 JSON —— 这条是上游 SigninHub 的教训：
 * 先解析会把 401 吞成「响应非 JSON」，用户看不出该重新登录。
 */
import { CapacitorHttp } from '@capacitor/core'

export interface HttpResult {
  status: number
  text: string
}

export interface HttpOptions {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  /** 单次请求超时（毫秒）。这些平台后端慢的时候会卡 20 秒以上。 */
  timeoutMs?: number
}

export async function http(url: string, options: HttpOptions = {}): Promise<HttpResult> {
  const method = options.method ?? 'GET'
  const timeout = options.timeoutMs ?? 20_000
  const res = await Promise.race([
    CapacitorHttp.request({
      url,
      method,
      headers: options.headers ?? {},
      data: options.body,
      connectTimeout: timeout,
      readTimeout: timeout,
      // 这些接口回的都是 JSON / HTML，别让原生层自作主张解析
      responseType: 'text',
    }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('请求超时')), timeout + 2_000)),
  ])
  const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '')
  return { status: res.status ?? 0, text }
}

/** 安全版 JSON.parse：失败回 `null`，让调用方决定怎么报错。 */
export function parseJson(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function num(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return fallback
}

export function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

export function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

export function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

/** SHA-256 → 十六进制（设备号 / 指纹派生用）。 */
export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
