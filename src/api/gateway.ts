/**
 * 本机 OpenAI 兼容网关（P3）的 TS 桥。
 *
 * 手机里跑着一个真的 /v1：别的客户端填 `http://127.0.0.1:8787/v1` + 本机 Key 就能用，
 * 不用电脑、不用任何中转服务器。
 *
 * 渠道清单存在 Preferences，每次变更整串推给原生（Tab 分隔，字段顺序见 Channel.parseAll）。
 */
import { Capacitor, registerPlugin, type Plugin } from '@capacitor/core'
import { Preferences } from '@capacitor/preferences'
import { ApiError } from './client'

export interface Channel {
  /** 对外模型前缀，也是渠道 id（英文/数字/短横线）。 */
  id: string
  name: string
  /** OpenAI 兼容根地址，含 /v1。 */
  baseUrl: string
  apiKey: string
  models: string[]
  enabled: boolean
  /** 'nokey' = 公开免费端点，不需要 Key。 */
  category: string
}

export interface GatewayStatus {
  running: boolean
  port: number
  lan: boolean
  baseUrl: string
  lanBaseUrl: string
  localKey: string
  requests: number
  failures: number
  lastError: string
  /** 原生网关是否已按「请求编号」记账（未接入时不发这个头，免得假装对得上）。 */
  supportsRequestId?: boolean
}

const STORE_KEY = 'aicenter.channels'

/**
 * 预置渠道：**打开就有得用**的那些。
 * - ModelScope 免费推理：魔搭的 OpenAI 兼容口，填自己的 ms- Key（App 里也能一键从保险箱带过来）。
 * - OFM 不再作为网关里的空渠道：它已经整块搬进 App（底部 OFM 面板，内置免费通道打开即用）。
 */
export const PRESET_CHANNELS: Channel[] = [
  {
    id: 'modelscope',
    name: 'ModelScope 免费推理',
    baseUrl: 'https://api-inference.modelscope.cn/v1',
    apiKey: '',
    models: ['Qwen/Qwen3-235B-A22B-Instruct-2507', 'deepseek-ai/DeepSeek-V3.1', 'Qwen/Qwen2.5-72B-Instruct'],
    enabled: false,
    category: '',
  },
]

/** 固定排最后的自建/外部渠道（OFM 这类要自己填地址的）。 */
const PIN_BOTTOM = new Set<string>()

/** 渲染与下发都走这个顺序：普通渠道保持原序，OFM 一定在最后。 */
export function orderChannels(list: Channel[]): Channel[] {
  const head: Channel[] = []
  const tail: Channel[] = []
  for (const c of list) {
    if (PIN_BOTTOM.has(c.id)) tail.push(c)
    else head.push(c)
  }
  return [...head, ...tail]
}

export async function loadChannels(): Promise<Channel[]> {
  try {
    const { value } = await Preferences.get({ key: STORE_KEY })
    if (!value) return PRESET_CHANNELS.map((c) => ({ ...c }))
    const parsed = JSON.parse(value) as Channel[]
    if (!Array.isArray(parsed) || parsed.length === 0) return PRESET_CHANNELS.map((c) => ({ ...c }))
    return orderChannels(parsed.map((c) => ({
      id: String(c.id ?? '').trim(),
      name: String(c.name ?? c.id ?? '').trim(),
      baseUrl: String(c.baseUrl ?? '').trim(),
      apiKey: String(c.apiKey ?? '').trim(),
      models: Array.isArray(c.models) ? c.models.map((m) => String(m).trim()).filter(Boolean) : [],
      enabled: !!c.enabled,
      category: String(c.category ?? ''),
    })))
  } catch {
    return PRESET_CHANNELS.map((c) => ({ ...c }))
  }
}

export async function saveChannels(list: Channel[]): Promise<void> {
  await Preferences.set({ key: STORE_KEY, value: JSON.stringify(orderChannels(list)) })
}

/** 渠道 → 原生配置串（Tab 分隔；换行分隔渠道）。 */
export function channelsConfig(list: Channel[]): string {
  return orderChannels(list)
    .filter((c) => c.id && c.baseUrl)
    .map((c) =>
      [
        c.id,
        c.name.replace(/[\t\n]/g, ' '),
        c.enabled ? '1' : '0',
        c.baseUrl,
        c.apiKey,
        c.models.join(','),
        c.category,
      ].join('\t'),
    )
    .join('\n')
}

/** 原生侧记的外部调用（别的 App / 电脑打本机 /v1 的流水）。 */
export interface GatewayUsageRow {
  at: number
  source: 'gateway'
  provider: string
  account?: string
  accountId?: string
  model: string
  prompt: number
  completion: number
  total: number
  credits: number | null
  /** 上游是否上报了 token usage（未上报时 token 为 0 但不能显示成 0 消耗）。 */
  usageKnown?: boolean
  requestId?: string
  creditUnit?: 'credit' | null
  traceVersion?: number
  failed?: boolean
}

interface AiGatewayPlugin extends Plugin {
  status(): Promise<GatewayStatus>
  usageLog(): Promise<{ entries: GatewayUsageRow[] }>
  clearUsageLog(): Promise<{ ok: boolean }>
  configure(options: { channels: string; port?: number; lan?: boolean }): Promise<GatewayStatus>
  start(): Promise<GatewayStatus>
  stop(): Promise<GatewayStatus>
  regenerateKey(): Promise<GatewayStatus>
}

const Native = Capacitor.isNativePlatform()
  ? registerPlugin<AiGatewayPlugin>('AiGateway')
  : null

function ensureNative(): void {
  if (!Native) throw new ApiError('本机网关只在 Android 版可用', 'not-native')
}

export async function gatewayStatus(): Promise<GatewayStatus> {
  ensureNative()
  return Native!.status()
}

/** 外部客户端调用流水（不是 App 内对话，App 内对话记在 usage-ledger 里）。 */
export async function gatewayUsageLog(): Promise<GatewayUsageRow[]> {
  if (!Native) return []
  try {
    const out = await Native.usageLog()
    const rows = Array.isArray(out?.entries) ? out.entries : []
    // 旧流水没有稳定请求号、或当年把 cost 混进了 credits：不带请求号/积分单位，只作统计，不可对账扣分
    return rows
      .filter((r) => r && typeof r.at === 'number')
      .map((r) => {
        const unit = r.creditUnit === 'credit' ? 'credit' : null
        const rid = typeof r.requestId === 'string' && r.requestId.trim() ? r.requestId.trim() : undefined
        const usageKnown = typeof r.usageKnown === 'boolean'
          ? r.usageKnown
          : (Number(r.prompt) > 0 || Number(r.completion) > 0 || Number(r.total) > 0)
        return {
          ...r,
          prompt: usageKnown && Number.isFinite(Number(r.prompt)) ? Number(r.prompt) : 0,
          completion: usageKnown && Number.isFinite(Number(r.completion)) ? Number(r.completion) : 0,
          total: usageKnown && Number.isFinite(Number(r.total)) ? Number(r.total) : 0,
          usageKnown,
          requestId: rid,
          creditUnit: unit,
          credits: unit === 'credit' ? r.credits : null,
        }
      })
  } catch {
    return []
  }
}

/** 清空原生网关的外部调用流水（清空用量页时一起清，防刷新后又冒出来）。 */
export async function clearGatewayUsageLog(): Promise<void> {
  if (!Native) return
  await Native.clearUsageLog()
}

/** 把渠道清单同步给原生并（重）启服务。 */
export async function applyChannels(list: Channel[], lan?: boolean): Promise<GatewayStatus> {
  ensureNative()
  return Native!.configure({ channels: channelsConfig(list), lan })
}

export async function startGateway(): Promise<GatewayStatus> {
  ensureNative()
  return Native!.start()
}

export async function stopGateway(): Promise<GatewayStatus> {
  ensureNative()
  return Native!.stop()
}

export async function regenerateKey(): Promise<GatewayStatus> {
  ensureNative()
  return Native!.regenerateKey()
}

/* ---------- 给外部客户端的「一键导入」文本 ---------- */

export interface ImportBundle {
  baseUrl: string
  apiKey: string
  models: string[]
  json: string
  text: string
}

export function buildImport(status: GatewayStatus, list: Channel[]): ImportBundle {
  const base = status.lan && status.lanBaseUrl ? status.lanBaseUrl : status.baseUrl
  const models: string[] = []
  for (const c of list) {
    if (!c.enabled || !c.baseUrl) continue
    for (const m of c.models) models.push(`${c.id}/${m}`)
  }
  const json = JSON.stringify(
    {
      provider: 'openai',
      name: 'AI聚合中心（本机）',
      base_url: base,
      api_key: status.localKey,
      models: models.slice(0, 30),
    },
    null,
    2,
  )
  const text = [
    `Base URL：${base}`,
    `API Key：${status.localKey}`,
    `模型名：${models.length ? models.slice(0, 6).join('、') + (models.length > 6 ? '…' : '') : '（还没启用渠道）'}`,
    '',
    'Cline / Roo / Cherry Studio / ChatBox / OpenAI SDK 都是这三样：',
    'OpenAI Compatible → 填 Base URL → 填 Key → 选模型。',
    '局域网模式要手机和对方在同一 WiFi，把 127.0.0.1 换成手机 IP。',
  ].join('\n')
  return { baseUrl: base, apiKey: status.localKey, models, json, text }
}
