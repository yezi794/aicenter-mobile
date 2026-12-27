/**
 * OFM 上游请求的传输层：Android 里走原生 `OfmHttp`（没有 CORS），
 * 浏览器里回退 fetch（会受 CORS 限制，只用于开发预览）。
 *
 * 背景：`opencode.ai` 对 OPTIONS 预检直接 404，WebView 里带 authorization /
 * x-opencode-* 的请求会被浏览器拦掉，表现就是「连不上网络」。
 */
import { Capacitor, registerPlugin } from '@capacitor/core'

interface ChunkEvent {
  id: string
  text?: string
  status?: number
  message?: string
}

interface OfmHttpPlugin {
  text(options: {
    url: string
    method?: string
    headers?: Record<string, string>
    body?: string
    timeout?: number
  }): Promise<{ status: number; text: string }>
  start(options: {
    id: string
    url: string
    method?: string
    headers?: Record<string, string>
    body?: string
    timeout?: number
  }): Promise<{ id: string }>
  abort(options: { id: string }): Promise<void>
  addListener(event: 'chunk' | 'done' | 'fail', cb: (event: ChunkEvent) => void): Promise<{ remove: () => void }>
}

const Native = Capacitor.isNativePlatform() ? registerPlugin<OfmHttpPlugin>('OfmHttp') : null

export function nativeHttpAvailable(): boolean {
  return !!Native
}

export class HttpStatusError extends Error {
  status: number
  body: string
  constructor(status: number, body: string) {
    super(`HTTP ${status}`)
    this.status = status
    this.body = body
  }
}

function netHint(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/CORS|Failed to fetch|NetworkError|Load failed/i.test(message)) {
    return '浏览器把这次请求拦了（跨域）。Android App 里走原生请求不会有这个问题，网页预览请用 App 测试。'
  }
  return message
}

/** 整段拿回文本（GET / 非流式 POST）。 */
export async function httpText(options: {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  timeout?: number
}): Promise<{ status: number; text: string }> {
  if (Native) {
    try {
      return await Native.text(options)
    } catch (error) {
      throw new Error(netHint(error))
    }
  }
  try {
    const response = await fetch(options.url, {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
    })
    const text = await response.text()
    return { status: response.status, text }
  } catch (error) {
    throw new Error(netHint(error))
  }
}

export interface StreamHandlers {
  onLine(line: string): void
  onEnd(status: number): void
  onError(message: string): void
}

/**
 * 流式请求（SSE）：每读到一行就回调一次。
 * 返回一个 abort 函数，用来取消（用户点「停止」或关闭页面）。
 */
export function httpStream(
  options: {
    url: string
    method?: string
    headers?: Record<string, string>
    body?: string
    timeout?: number
  },
  handlers: StreamHandlers,
): () => void {
  if (Native) {
    const id = `ofm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    let finished = false
    const subs: { remove: () => void }[] = []
    const cleanup = () => {
      for (const sub of subs) {
        try {
          sub.remove()
        } catch {
          /* ignore */
        }
      }
      subs.length = 0
    }
    void (async () => {
      subs.push(
        await Native.addListener('chunk', (event) => {
          if (event.id !== id || !event.text) return
          for (const line of event.text.split('\n')) {
            if (line.length) handlers.onLine(line)
          }
        }),
      )
      subs.push(
        await Native.addListener('done', (event) => {
          if (event.id !== id || finished) return
          finished = true
          cleanup()
          handlers.onEnd(event.status ?? 200)
        }),
      )
      subs.push(
        await Native.addListener('fail', (event) => {
          if (event.id !== id || finished) return
          finished = true
          cleanup()
          handlers.onError(event.message || '请求失败')
        }),
      )
      try {
        await Native.start({ id, ...options })
      } catch (error) {
        finished = true
        cleanup()
        handlers.onError(netHint(error))
      }
    })()
    return () => {
      if (finished) return
      finished = true
      cleanup()
      void Native.abort({ id })
    }
  }

  // 浏览器回退：普通 fetch + reader
  const controller = new AbortController()
  void (async () => {
    try {
      const response = await fetch(options.url, {
        method: options.method ?? 'POST',
        headers: options.headers,
        body: options.body,
        signal: controller.signal,
      })
      const text = await response.text()
      for (const line of text.split('\n')) if (line.length) handlers.onLine(line)
      handlers.onEnd(response.status)
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') handlers.onEnd(499)
      else handlers.onError(netHint(error))
    }
  })()
  return () => controller.abort()
}
