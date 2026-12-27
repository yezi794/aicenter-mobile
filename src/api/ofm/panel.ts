/** OFM 面板的几个开关（渠道启用状态、隐藏策略、探活结果），只存本机。 */
import { Preferences } from '@capacitor/preferences'
import { shallowRef } from 'vue'

const KEY = 'aicenter.ofm.panel'

export interface PanelState {
  /** 内置免费通道开关 */
  builtin: boolean
  /** Kilo 免费通道开关（匿名可用，EAC 的替代 route） */
  kilo: boolean
  /** 自建 OFM 服务开关 */
  service: boolean
  /** 启用哪些第三方密钥路由（apiKeyEntry.id） */
  routes: string[]
  /** 只显示免费档 */
  freeOnly: boolean
  /** 探活结果：modelId -> {ok, at} */
  probes: Record<string, { ok: boolean; at: number; message?: string }>
}

const DEFAULTS: PanelState = { builtin: true, kilo: true, service: false, routes: [], freeOnly: false, probes: {} }

export const panel = shallowRef<PanelState>({ ...DEFAULTS })
let loaded = false

export async function loadPanel(): Promise<PanelState> {
  if (loaded) return panel.value
  loaded = true
  try {
    const { value } = await Preferences.get({ key: KEY })
    if (value) panel.value = { ...DEFAULTS, ...(JSON.parse(value) as Partial<PanelState>) }
  } catch {
    panel.value = { ...DEFAULTS }
  }
  return panel.value
}

export async function savePanel(patch: Partial<PanelState>): Promise<void> {
  panel.value = { ...panel.value, ...patch }
  try {
    await Preferences.set({ key: KEY, value: JSON.stringify(panel.value) })
  } catch {
    /* ignore */
  }
}

export async function markProbe(id: string, ok: boolean, message?: string): Promise<void> {
  const probes = { ...panel.value.probes, [id]: { ok, at: Date.now(), message } }
  await savePanel({ probes })
}
