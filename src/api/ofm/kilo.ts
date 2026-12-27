/**
 * Kilo 免费通道（EAC 的替代方案之一）。
 *
 * OFM 桌面端的 EAC 渠道走的是自家「密封网关 + GitHub 点星授权」，凭据 AES 密封、
 * 请求要 HMAC 签名、还要宿主门禁，纯手机端拿不到。Kilo 网关则提供一批**匿名可用的
 * 免费模型**（`:free` / `isFree:true` 那 16 个），不需要登录、不需要 Key，和 EAC
 * 那批模型高度重合（nemotron 系列、flint 等），可以直接当免登录的替代通道用。
 *
 * 注意：
 *  - Kilo 网关的 OPTIONS 预检返回 503 且不带 CORS 头 —— WebView 里 fetch 必挂，
 *    只能走原生 `httpText` / `httpStream`（与内置免费通道一样）。
 *  - 官方在模型描述里写明「Prompts may be logged by the upstream provider」，
 *    别往里发敏感内容。
 */
import type { OfmModel } from '../ofm'
import { httpStream, httpText } from './native-http'

export const KILO_BASE = 'https://ai-gateway.kilo.ai/api/v1'

const KILO_HEADERS: Record<string, string> = {
  'http-referer': 'https://kilo.ai/',
  'x-title': 'Our Free Model',
  'user-agent': 'Our Free Model',
}

/** 少数免费但 id 不带标记、只有 isFree=true 的模型；用于目录没加载时的兜底判断。 */
const KNOWN_FREE = new Set(['reflection/beam-contributor', 'stealth/glyph-cluster'])

const kiloIds = new Set<string>()

function isKiloFreeRow(row: Record<string, unknown>): boolean {
  const id = String(row.id ?? '')
  if (!id) return false
  if (row.isFree === true || row.is_free === true) return true
  if (KNOWN_FREE.has(id)) return true
  if (/:free$/i.test(id)) return true
  if (/(^|\/)free$/i.test(id)) return true // kilo-auto/free、openrouter/free
  if (/-free$/i.test(id)) return true // upstage/solar-mini-4-5-free
  return false
}

/** 根据 id 判断是不是 Kilo 免费模型的兜底（目录已加载时查缓存集合）。 */
export function isKiloModelId(id: string): boolean {
  if (kiloIds.has(id)) return true
  if (KNOWN_FREE.has(id)) return true
  if (/:free$/i.test(id)) return true
  if (/^(kilo-auto|openrouter)\/free$/i.test(id)) return true
  if (/^upstage\/solar-mini-4-5-free$/i.test(id)) return true
  return false
}

function cleanDescription(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
}

function toOfmModel(row: Record<string, unknown>): OfmModel {
  const id = String(row.id ?? '')
  const top = (row.top_provider ?? {}) as { context_length?: number; max_completion_tokens?: number }
  const arch = (row.architecture ?? {}) as { input_modalities?: string[] }
  const params = Array.isArray(row.supported_parameters)
    ? (row.supported_parameters as unknown[]).map((p) => String(p).toLowerCase())
    : []
  const out: OfmModel = {
    id,
    owned_by: String(row.owned_by ?? (id.includes('/') ? id.split('/')[0] : 'kilo')),
    x_ofm_free: true,
    x_ofm_kilo: true,
  }
  const ctx = Number(row.context_length ?? top.context_length)
  if (Number.isFinite(ctx) && ctx > 0) out.context_window = ctx
  const maxOut = Number(top.max_completion_tokens)
  if (Number.isFinite(maxOut) && maxOut > 0) out.max_output = maxOut
  const caps = ['chat']
  if (Array.isArray(arch.input_modalities) && arch.input_modalities.some((m) => /image/i.test(String(m)))) caps.push('vision')
  if (params.some((p) => /reason|think/.test(p))) caps.push('reasoning')
  if (!params.includes('tools')) caps.push('no-tools')
  out.x_ofm_capabilities = caps
  const desc = cleanDescription(row.description)
  if (desc) out.description = desc
  return out
}

/** 拉 Kilo 免费模型清单（只留免费档）。结果 id 记入内存集合，供流式分派用。 */
export async function listKiloModels(): Promise<OfmModel[]> {
  const res = await httpText({
    url: `${KILO_BASE}/models`,
    method: 'GET',
    headers: { ...KILO_HEADERS, accept: 'application/json' },
    timeout: 30000,
  })
  if (res.status >= 400) throw new Error(explainKiloError(res.status, res.text))
  let payload: { data?: Record<string, unknown>[] }
  try {
    payload = JSON.parse(res.text) as { data?: Record<string, unknown>[] }
  } catch {
    throw new Error('Kilo 返回的不是 JSON（可能被网关拦了）')
  }
  const rows = Array.isArray(payload.data) ? payload.data : []
  const free = rows.filter((r) => isKiloFreeRow(r))
  const models = free.map(toOfmModel).filter((m) => m.id)
  for (const m of models) kiloIds.add(m.id)
  return models.sort((a, b) => a.id.localeCompare(b.id))
}

export function explainKiloError(status: number, body: string): string {
  let detail = body.trim().slice(0, 240)
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string; type?: string } | string; message?: string }
    if (typeof parsed.error === 'string') detail = parsed.error
    else if (parsed.error?.message) detail = parsed.error.message
    else if (parsed.message) detail = parsed.message
  } catch {
    /* 原文 */
  }
  if (status === 429) return `Kilo 免费通道被限流了（429）：${detail || '稍后再试'}`
  if (status === 499) return '已取消'
  return `Kilo 免费通道返回 HTTP ${status}：${detail || '未知错误'}`
}

export interface KiloDelta {
  content?: string
  reasoning?: string
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
}

export interface KiloStreamOptions {
  model: string
  messages: Array<{ role: string; content: string }>
  effort?: string
  signal?: AbortSignal
  onDelta: (delta: KiloDelta) => void
}

/** Kilo 免费通道流式对话（OpenAI 兼容 SSE，无 Key）。 */
export async function streamKiloChat(opts: KiloStreamOptions): Promise<void> {
  const { model, messages, signal, onDelta } = opts
  const body: Record<string, unknown> = {
    model,
    stream: true,
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
  }
  if (opts.effort && opts.effort !== 'auto') body.reasoning_effort = opts.effort
  let lastError = ''

  const handle = (line: string) => {
    const t = line.trim()
    if (!t.startsWith('data:')) return
    const payload = t.slice(5).trim()
    if (!payload || payload === '[DONE]') return
    if (/"error"/.test(payload)) lastError = payload
    let chunk: {
      error?: { message?: string } | string
      choices?: { delta?: { content?: string | null; reasoning?: string | null; reasoning_content?: string | null } }[]
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
    }
    try {
      chunk = JSON.parse(payload)
    } catch {
      return
    }
    if (typeof chunk.error === 'string') throw new Error(chunk.error)
    if (chunk.error?.message) throw new Error(chunk.error.message)
    const delta = chunk.choices?.[0]?.delta
    const reasoning = delta?.reasoning ?? delta?.reasoning_content
    if (reasoning || delta?.content) onDelta({ content: delta?.content ?? undefined, reasoning: reasoning ?? undefined })
    if (chunk.usage) onDelta({ usage: chunk.usage })
  }

  await new Promise<void>((resolve, reject) => {
    const abort = httpStream(
      {
        url: `${KILO_BASE}/chat/completions`,
        method: 'POST',
        headers: { ...KILO_HEADERS, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(body),
      },
      {
        onLine: (line) => {
          try {
            handle(line)
          } catch (error) {
            reject(error)
          }
        },
        onEnd: (status) => {
          if (status === 499) {
            resolve()
            return
          }
          if (status >= 400) {
            reject(new Error(explainKiloError(status, lastError || '')))
            return
          }
          resolve()
        },
        onError: (message) => reject(new Error(message)),
      },
    )
    if (signal) {
      if (signal.aborted) {
        abort()
        resolve()
        return
      }
      signal.addEventListener('abort', abort, { once: true })
    }
  })
}

/** 探活：非流式发一句最短的话。 */
export async function probeKiloModel(modelId: string): Promise<{ ok: boolean; message: string; ms: number }> {
  const started = Date.now()
  try {
    const res = await httpText({
      url: `${KILO_BASE}/chat/completions`,
      method: 'POST',
      headers: { ...KILO_HEADERS, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ model: modelId, stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] }),
      timeout: 45000,
    })
    const ms = Date.now() - started
    if (res.status >= 400) return { ok: false, message: explainKiloError(res.status, res.text), ms }
    return { ok: true, message: `HTTP ${res.status} · ${ms} ms`, ms }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e), ms: Date.now() - started }
  }
}