/**
 * OFM（Our Free Model）内置模块 —— 把整个 OFM 搬进 App，像插件一样挂在底部标签里。
 *
 * 两种模式：
 * - `builtin`（默认）：**内置免费通道**，直接走 OFM 的免费上游（opencode.ai），
 *   请求整形与会话身份照 OFM 源码移植（见 `./ofm/free-lane.ts`），不用电脑、不用填地址；
 * - `service`：连你自己跑的 OFM 服务（地址 + Key），并把它登记成本机网关的一条渠道（`ofm/<模型>`）。
 *
 * 模型清单原样保留 `context_window`、`x_ofm_capabilities`、`x_ofm_efforts`、
 * `x_ofm_effort_default`，界面直接展示，不编造。
 */
import { Preferences } from '@capacitor/preferences'
import { loadChannels, orderChannels, saveChannels } from './gateway'
import { listFreeModels, streamFreeChat } from './ofm/free-lane'
import { isKiloModelId, listKiloModels, streamKiloChat } from './ofm/kilo'
import { loadPanel, panel } from './ofm/panel'
import { recordRequest } from './ofm/usage'

const CONFIG_KEY = 'aicenter.ofm'

export type OfmMode = 'builtin' | 'service'

export interface OfmConfig {
  /** builtin = 内置免费通道；service = 自建 OFM 服务。 */
  mode: OfmMode
  /** 服务根地址（仅 service 模式）；`/v1` 由 apiRoot() 补。 */
  baseUrl: string
  apiKey: string
  /** 是否把 OFM 登记成本机网关的一条渠道（仅 service 模式）。 */
  asChannel: boolean
}

export interface OfmModel {
  id: string
  owned_by?: string
  context_window?: number
  max_output?: number
  description?: string
  /** chat / vision / reasoning … */
  x_ofm_capabilities?: string[]
  /** 支持哪些思考档位，例如 none / low / high / max */
  x_ofm_efforts?: string[]
  x_ofm_effort_default?: string
  /** 目录里标出来的免费档（App 内置免费通道能直接聊）。 */
  x_ofm_free?: boolean
  /** 需要登录/Key 才能用（免费通道之外的渠道）。 */
  x_ofm_needs_auth?: boolean
  /** 来自 Kilo 免费通道（匿名可用，EAC 替代）。 */
  x_ofm_kilo?: boolean
}

export type EffortChoice = 'auto' | 'none' | 'low' | 'high' | 'max'

export interface OfmUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

const config: OfmConfig = { mode: 'builtin', baseUrl: '', apiKey: '', asChannel: true }
let loaded = false

export function normalizeBaseUrl(raw: string): string {
  let value = (raw ?? '').trim()
  if (!value) return ''
  if (!/^https?:\/\//i.test(value)) value = `http://${value}`
  return value.replace(/\/+$/, '')
}

export function apiRoot(baseUrl = config.baseUrl): string {
  const base = normalizeBaseUrl(baseUrl)
  if (!base) return ''
  return /\/v1$/i.test(base) ? base : `${base}/v1`
}

export async function loadOfmConfig(): Promise<OfmConfig> {
  if (loaded) return { ...config }
  try {
    const { value } = await Preferences.get({ key: CONFIG_KEY })
    if (value) {
      const parsed = JSON.parse(value) as Partial<OfmConfig>
      config.mode = parsed.mode === 'service' ? 'service' : 'builtin'
      config.baseUrl = normalizeBaseUrl(parsed.baseUrl ?? '')
      config.apiKey = String(parsed.apiKey ?? '').trim()
      config.asChannel = parsed.asChannel !== false
    }
  } catch {
    /* 存坏了当没配过 */
  }
  loaded = true
  return { ...config }
}

export async function saveOfmConfig(next: OfmConfig): Promise<OfmConfig> {
  config.mode = next.mode === 'service' ? 'service' : 'builtin'
  config.baseUrl = normalizeBaseUrl(next.baseUrl)
  config.apiKey = next.apiKey.trim()
  config.asChannel = !!next.asChannel
  loaded = true
  await Preferences.set({ key: CONFIG_KEY, value: JSON.stringify(config) })
  return { ...config }
}

export function currentOfmConfig(): OfmConfig {
  return { ...config }
}

export function isOfmReady(): boolean {
  return config.mode === 'builtin' || config.baseUrl !== ''
}

function authHeaders(apiKey = config.apiKey): Record<string, string> {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
}

/** 把 fetch 的报错翻成人话（手机端最常见：不同 WiFi / 地址写错 / 服务没开）。 */
export function explainOfmError(error: unknown, baseUrl = config.baseUrl): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/Failed to fetch|NetworkError|Load failed|net::|ERR_/i.test(message)) {
    return config.mode === 'builtin'
      ? '连不上免费通道：检查手机网络，或稍后再试。'
      : `连不上 ${baseUrl || 'OFM 服务'}：确认 OFM 在跑、地址端口没抄错、手机和它同一个 WiFi。`
  }
  return message
}

async function readError(response: Response): Promise<string> {
  let body = ''
  try {
    body = await response.text()
  } catch {
    /* ignore */
  }
  if (body) {
    try {
      const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string }
      const detail =
        typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? parsed.message
      if (detail) return detail
    } catch {
      /* 不是 JSON，原样带出去 */
    }
    return body.slice(0, 240)
  }
  if (response.status === 401 || response.status === 403) return 'Key 不对（401/403）'
  return `OFM 返回 ${response.status}`
}

/** 拉模型清单（连接测试也用它）。内置模式直接拉免费通道目录。 */
export async function probeOfm(baseUrl = config.baseUrl, apiKey = config.apiKey): Promise<OfmModel[]> {
  if (config.mode === 'builtin') {
    const list = await listFreeModels()
    await loadPanel()
    if (panel.value.kilo) {
      try {
        const kilo = await listKiloModels()
        const seen = new Set(list.map((m) => m.id))
        for (const m of kilo) if (!seen.has(m.id)) list.push(m)
      } catch {
        /* Kilo 挂了不影响主目录 */
      }
    }
    if (list.length === 0) throw new Error('免费通道这次没返回模型，稍后再试')
    return list.sort((a, b) => a.id.localeCompare(b.id))
  }
  const root = apiRoot(baseUrl)
  if (!root) throw new Error('先填 OFM 服务地址')
  let response: Response
  try {
    response = await fetch(`${root}/models`, { headers: authHeaders(apiKey) })
  } catch (error) {
    throw new Error(explainOfmError(error, baseUrl))
  }
  if (!response.ok) throw new Error(await readError(response))
  const payload = (await response.json()) as { data?: OfmModel[] }
  const models = (payload.data ?? []).filter((m) => typeof m?.id === 'string' && m.id)
  if (models.length === 0) throw new Error('连上了，但没返回任何模型（OFM 可能还在刷新频道）')
  return models.sort((a, b) => a.id.localeCompare(b.id))
}

/** 能力标签 / 上下文长度：界面直接用，不在别处重复实现。 */
export function capsOf(model?: OfmModel): string[] {
  return model?.x_ofm_capabilities ?? []
}

export function contextLabel(model?: OfmModel): string {
  const window = model?.context_window
  if (!window) return ''
  if (window >= 1000) return `${Math.round(window / 1000)}k 上下文`
  return `${window} 上下文`
}

/** 「自动挑一个」：优先支持 reasoning 的、上下文最大的那个。 */
export function autoPickModel(models: OfmModel[]): OfmModel | null {
  if (models.length === 0) return null
  const score = (m: OfmModel) => {
    const caps = capsOf(m).map((c) => c.toLowerCase())
    const reasoning =
      caps.some((c) => c.includes('reason') || c.includes('think')) || (m.x_ofm_efforts?.length ?? 0) > 0 ? 1 : 0
    return reasoning * 10_000_000 + (m.context_window ?? 0)
  }
  return [...models].sort((a, b) => score(b) - score(a))[0]
}

export interface StreamHandlers {
  onDelta?(text: string): void
  onReasoning?(text: string): void
  onUsage?(usage: OfmUsage): void
}

/** 流式对话：内置模式走免费通道整形；service 模式走 `/v1/chat/completions`。 */
export async function streamOfm(
  options: {
    model: string
    messages: { role: string; content: string }[]
    effort?: EffortChoice
    sessionKey?: string
    signal?: AbortSignal
  } & StreamHandlers,
): Promise<void> {
  if (config.mode === 'builtin') {
    const usageSeen: { prompt_tokens?: number; completion_tokens?: number } = {}
    if (isKiloModelId(options.model)) {
      try {
        await streamKiloChat({
          model: options.model,
          messages: options.messages,
          effort: options.effort,
          signal: options.signal,
          onDelta: (d) => {
            if (d.reasoning) options.onReasoning?.(d.reasoning)
            if (d.content) options.onDelta?.(d.content)
            if (d.usage) {
              usageSeen.prompt_tokens = d.usage.prompt_tokens
              usageSeen.completion_tokens = d.usage.completion_tokens
              options.onUsage?.(d.usage)
            }
          },
        })
      } catch (error) {
        void recordRequest({ failed: true })
        if ((error as Error)?.name === 'AbortError') return
        throw error
      }
      void recordRequest({ prompt: usageSeen?.prompt_tokens, completion: usageSeen?.completion_tokens })
      return
    }
    try {
      await streamFreeChat({
        model: options.model,
        messages: options.messages,
        effort: options.effort,
        sessionKey: options.sessionKey,
        signal: options.signal,
        onDelta: (d) => {
          if (d.reasoning) options.onReasoning?.(d.reasoning)
          if (d.content) options.onDelta?.(d.content)
          if (d.usage) {
            usageSeen.prompt_tokens = d.usage.prompt_tokens
            usageSeen.completion_tokens = d.usage.completion_tokens
            options.onUsage?.(d.usage)
          }
        },
      })
    } catch (error) {
      void recordRequest({ failed: true })
      if ((error as Error)?.name === 'AbortError') return
      throw error
    }
    void recordRequest({ prompt: usageSeen?.prompt_tokens, completion: usageSeen?.completion_tokens })
    return
  }

  const root = apiRoot()
  if (!root) throw new Error('还没配 OFM 地址')
  const body: Record<string, unknown> = {
    model: options.model,
    messages: options.messages,
    stream: true,
  }
  if (options.effort && options.effort !== 'auto') body.reasoning_effort = options.effort

  let response: Response
  try {
    response = await fetch(`${root}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(body),
      signal: options.signal,
    })
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') return
    throw new Error(explainOfmError(error))
  }
  if (!response.ok) throw new Error(await readError(response))
  if (!response.body) throw new Error('OFM 没返回流')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const handle = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') return
    let chunk: {
      error?: { message?: string }
      choices?: {
        delta?: { content?: string | null; reasoning?: string | null; reasoning_content?: string | null }
      }[]
      usage?: OfmUsage
    }
    try {
      chunk = JSON.parse(payload)
    } catch {
      return
    }
    if (chunk.error?.message) throw new Error(chunk.error.message)
    const delta = chunk.choices?.[0]?.delta
    const reasoning = delta?.reasoning ?? delta?.reasoning_content
    if (reasoning) options.onReasoning?.(reasoning)
    if (delta?.content) options.onDelta?.(delta.content)
    if (chunk.usage) options.onUsage?.(chunk.usage)
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) handle(line)
    }
    if (buffer) handle(buffer)
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') return
    throw error
  } finally {
    reader.releaseLock?.()
  }
}

/* ---------------- 登记成本机网关的一条渠道（service 模式） ---------------- */

export async function syncOfmChannel(models: OfmModel[]): Promise<boolean> {
  if (config.mode === 'builtin') return false
  const root = apiRoot()
  if (!root || models.length === 0) return false
  const list = await loadChannels()
  const index = list.findIndex((c) => c.id === 'ofm')
  const next = {
    id: 'ofm',
    name: 'OFM 免费模型池',
    baseUrl: root,
    apiKey: config.apiKey,
    models: models.map((m) => m.id),
    enabled: config.asChannel,
    category: '',
  }
  if (index >= 0) list[index] = next
  else list.push(next)
  await saveChannels(orderChannels(list))
  return true
}

/** 关掉「作为网关渠道」时，把 OFM 从渠道表里停用（保留配置，随时能再开）。 */
export async function disableOfmChannel(): Promise<void> {
  const list = await loadChannels()
  const target = list.find((c) => c.id === 'ofm')
  if (!target) return
  target.enabled = false
  await saveChannels(orderChannels(list))
}
