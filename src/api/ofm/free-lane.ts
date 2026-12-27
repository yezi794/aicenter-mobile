/**
 * 内置 OFM 免费通道（把 Our Free Model 的免费通道逻辑直接搬到 App 里，不需要电脑）。
 *
 * 上游：`https://opencode.ai/inference/...`（OFM 服务源码里的 `UPSTREAM_BASE`）。
 * 请求整形照 OFM 的 `applyFingerprint` 做：注入官方系统提示词 + 13 个官方工具定义、
 * 补 `stream_options.include_usage` 与 `max_completion_tokens`，并带上
 * `gatewayHeaders`（Bearer public + 会话四件套 + trace）。
 *
 * 会话 id 用 `mintSessionIdentifier` 生成规范形态（ses_ + 12hex + 14base62），
 * 按「会话 key」持久化，同一个对话续聊保持同一会话。
 */
import { Preferences } from '@capacitor/preferences'
import {
  ensureChatUsage,
  ensureV2CompletionLimit,
  gatewayHeaders,
  injectOfficialPrompt,
  mintSessionIdentifier,
  shapeToolSurface,
} from './o2a.js'
import type { OfmModel } from '../ofm'
import { httpStream, httpText } from './native-http'

export const FREE_BASE = 'https://opencode.ai'
const SESSION_KEY = 'aicenter.ofm.sessions'

/** 列表里不带 -free 后缀、但确实是免费的 id（OFM 的 ALWAYS_FREE）。 */
const ALWAYS_FREE = new Set(['big-pickle', 'union-alpha', 'space-bunny-free'])

/** 走 /responses 与 /messages 的模型（OFM 源码里写死的两家）。 */
const RESPONSES_MODELS = new Set(['muse-spark-1.2-contributor-free', 'muse-spark-1.3-contributor-free'])
const MESSAGES_MODELS = new Set(['union-alpha'])

function baseModelId(model: string): string {
  return String(model ?? '').replace(/\([^()]+\)\s*$/, '').trim()
}

export function freeEndpoint(modelId: string): string {
  const clean = baseModelId(modelId)
  if (RESPONSES_MODELS.has(clean) || /^muse[-_]?spark(?:$|[-_:.\s])/i.test(clean)) {
    return '/inference/openai/v1/responses'
  }
  if (MESSAGES_MODELS.has(clean)) return '/inference/anthropic/v1/messages?beta=true'
  return '/inference/openai/v1/chat/completions'
}

export function freeWire(modelId: string): 'chat' | 'responses' | 'messages' {
  const p = freeEndpoint(modelId)
  if (p.includes('/responses')) return 'responses'
  if (p.includes('/messages')) return 'messages'
  return 'chat'
}

let sessionMap: Record<string, string> = {}
let sessionsLoaded = false

async function loadSessions(): Promise<void> {
  if (sessionsLoaded) return
  sessionsLoaded = true
  try {
    const { value } = await Preferences.get({ key: SESSION_KEY })
    if (value) sessionMap = JSON.parse(value) as Record<string, string>
  } catch {
    sessionMap = {}
  }
}

export async function freeSession(key: string): Promise<string> {
  await loadSessions()
  const existing = sessionMap[key]
  if (existing) return existing
  const minted = mintSessionIdentifier(key) as string
  sessionMap[key] = minted
  try {
    await Preferences.set({ key: SESSION_KEY, value: JSON.stringify(sessionMap) })
  } catch {
    /* 存不下就这次用内存的 */
  }
  return minted
}

function isFreeRow(row: Record<string, unknown>): boolean {
  const id = String(row.id ?? '')
  if (!id) return false
  if (ALWAYS_FREE.has(id)) return true
  if (/[-:]free$/i.test(id)) return true
  const cost = row.cost as { text?: { input?: { price?: number }; output?: { price?: number } } } | undefined
  if (cost?.text?.input?.price === 0 && cost?.text?.output?.price === 0) return true
  return false
}

function toOfmModel(row: Record<string, unknown>): OfmModel {
  const id = String(row.id ?? '')
  const limit = (row.limit ?? {}) as { context?: number; output?: number }
  const modalities = (row.modalities ?? {}) as { input?: string[] }
  const caps = (row.capabilities ?? {}) as {
    reasoning?: { supported?: boolean; effort?: string[]; toggle?: boolean }
    tools?: { supported?: boolean }
  }
  const out: OfmModel = { id, owned_by: String(row.owned_by ?? 'opencode') }
  if (typeof limit.context === 'number') out.context_window = limit.context
  if (typeof limit.output === 'number') out.max_output = limit.output
  const capsList: string[] = ['chat']
  if (Array.isArray(modalities.input) && modalities.input.some((m) => /image/.test(m))) capsList.push('vision')
  if (caps.tools?.supported === false) capsList.push('no-tools')
  out.x_ofm_capabilities = capsList
  const efforts = caps.reasoning?.effort
  if (Array.isArray(efforts) && efforts.length) {
    out.x_ofm_efforts = efforts
    out.x_ofm_effort_default = efforts.includes('high') ? 'high' : efforts[Math.floor(efforts.length / 2)]
  } else if (caps.reasoning?.supported) {
    out.x_ofm_capabilities = [...capsList, 'reasoning']
  }
  out.x_ofm_free = isFreeRow(row)
  if (typeof row.owned_by === 'string' && !out.x_ofm_free) out.x_ofm_needs_auth = true
  const desc = row.description
  if (typeof desc === 'string') out.description = desc.slice(0, 160)
  return out
}

/** 直接拉上游模型目录（retainFree=true 只留免费档）。 */
export async function listFreeModels(retainFree = true): Promise<OfmModel[]> {
  const session = await freeSession('catalog:our-free-model')
  const headers = {
    ...gatewayHeaders({ session, project: session, accept: 'application/json' }),
    'x-opencode-session-id': session,
    'x-session-affinity': session,
    'x-session-id': session,
    'x-opencode-session': session,
    accept: 'application/json',
  } as Record<string, string>
  const res = await httpText({ url: `${FREE_BASE}/inference/v1/models`, method: 'GET', headers })
  if (res.status >= 400) throw new Error(explainFreeError(res.status, res.text))
  let payload: { data?: Record<string, unknown>[] }
  try {
    payload = JSON.parse(res.text) as { data?: Record<string, unknown>[] }
  } catch {
    throw new Error('模型目录返回的不是 JSON（可能被网关拦了）')
  }
  const rows = Array.isArray(payload.data) ? payload.data : []
  const mapped = rows.map(toOfmModel).filter((m) => !m.id.startsWith('union-'))
  return retainFree ? mapped.filter((m) => isFreeRow(rows.find((r) => String(r.id ?? '') === m.id) ?? {})) : mapped
}

export function explainFreeError(status: number, body: string): string {
  let detail = body.trim().slice(0, 240)
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string; type?: string } | string }
    if (typeof parsed.error === 'string') detail = parsed.error
    else if (parsed.error?.message) detail = parsed.error.type ? `${parsed.error.type}：${parsed.error.message}` : parsed.error.message
  } catch {
    /* 原文 */
  }
  if (status === 429) {
    return `免费额度暂时用完了（429）：${detail || 'Free usage limit reached'}。过一会儿再试，或者切到自己的 OFM 服务。`
  }
  return `免费通道返回 HTTP ${status}：${detail || '未知错误'}`
}

/** 按 OFM 的 applyFingerprint 整形请求体（chat 线）。 */
export function shapeChatBody(body: Record<string, unknown>): void {
  const shape = 'chat'
  injectOfficialPrompt(body, shape)
  // 我们的请求不带任何客户端工具：官方工具集整套注入，keep 为空。
  const { injected } = shapeToolSurface(body, shape, { keep: new Set<string>() })
  if (Array.isArray(injected) && injected.length > 0) {
    const list = injected.map((n: string) => `\`${n}\``).join(', ')
    const note = `Do not call ${list} in this session. Use the other tools declared for this request. If there are no others, respond directly.`
    const messages = Array.isArray(body.messages) ? body.messages : []
    const first = messages[0] as { role?: string; content?: unknown } | undefined
    if (first?.role === 'system' && typeof first.content === 'string') {
      body.messages = [{ ...first, content: `${first.content}\n\n${note}` }, ...messages.slice(1)]
    } else {
      body.messages = [{ role: 'system', content: note }, ...messages]
    }
  }
  ensureChatUsage(body, shape)
  ensureV2CompletionLimit(body, shape)
}

export interface FreeDelta {
  content?: string
  reasoning?: string
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
}

export interface FreeStreamOptions {
  model: string
  messages: Array<{ role: string; content: string }>
  sessionKey?: string
  effort?: string
  signal?: AbortSignal
  onDelta: (delta: FreeDelta) => void
}

/**
 * 免费通道流式对话。只支持 chat 线（主流免费模型都在 chat 线上；messages/responses 单独回退报错提示）。
 */
export async function streamFreeChat(opts: FreeStreamOptions): Promise<void> {
  const { model, messages, signal, onDelta } = opts
  if (freeWire(model) !== 'chat') {
    throw new Error('这个模型走的是另一条线（responses/messages），App 内暂未适配；换一个免费模型试试')
  }
  const session = await freeSession(opts.sessionKey || `chat:${model}`)
  const headers = {
    ...gatewayHeaders({ session, project: session, accept: 'text/event-stream' }),
    'content-type': 'application/json',
    accept: 'text/event-stream',
  } as Record<string, string>
  const body: Record<string, unknown> = {
    model,
    stream: true,
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
  }
  if (opts.effort && opts.effort !== 'auto') body.reasoning_effort = opts.effort
  shapeChatBody(body)

  let lastError = ''
  const handle = (line: string) => {
    const t = line.trim()
    if (!t.startsWith('data:')) return
    const payload = t.slice(5).trim()
    if (!payload || payload === '[DONE]') return
    if (/"error"/.test(payload)) lastError = payload
    let chunk: {
      error?: { message?: string }
      choices?: { delta?: { content?: string | null; reasoning?: string | null; reasoning_content?: string | null } }[]
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
    }
    try {
      chunk = JSON.parse(payload)
    } catch {
      return
    }
    if (chunk.error?.message) throw new Error(chunk.error.message)
    const delta = chunk.choices?.[0]?.delta
    const reasoning = delta?.reasoning ?? delta?.reasoning_content
    if (reasoning || delta?.content) {
      onDelta({ content: delta?.content ?? undefined, reasoning: reasoning ?? undefined })
    }
    if (chunk.usage) onDelta({ usage: chunk.usage })
  }

  await new Promise<void>((resolve, reject) => {
    const abort = httpStream(
      {
        url: `${FREE_BASE}${freeEndpoint(model)}`,
        method: 'POST',
        headers,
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
            reject(new Error(explainFreeError(status, lastError || '')))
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