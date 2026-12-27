/**
 * 模型目录 / 探活。
 *  - 目录：内置免费通道拉上游全部模型，标出「免费可直聊」与「需要授权」；
 *  - 探活：对免费档发一个最小请求，真跑通才算「已探活可用」（不伪造状态）。
 */
import { listFreeModels, shapeChatBody, freeSession, freeEndpoint, FREE_BASE } from './free-lane'
import { gatewayHeaders } from './o2a.js'
import { httpText } from './native-http'
import { explainFreeError } from './free-lane'
import { isKiloModelId, listKiloModels, probeKiloModel } from './kilo'
import { loadPanel, panel } from './panel'
import type { OfmModel } from '../ofm'

export interface CatalogResult {
  models: OfmModel[]
  freeCount: number
  authCount: number
}

export async function loadCatalog(): Promise<CatalogResult> {
  await loadPanel()
  const models = await listFreeModels(false)
  // Kilo 免费通道（EAC 替代）：挂了不影响主目录
  if (panel.value.kilo) {
    try {
      const kilo = await listKiloModels()
      const seen = new Set(models.map((m) => m.id))
      for (const m of kilo) {
        if (seen.has(m.id)) continue
        seen.add(m.id)
        models.push(m)
      }
    } catch {
      /* Kilo 不可用时静默跳过，主目录照常 */
    }
  }
  const freeCount = models.filter((m) => m.x_ofm_free).length
  return { models, freeCount, authCount: models.length - freeCount }
}

/** 探活：发一句最短的话，能拿到 200 且没报错就算可用。 */
export async function probeModel(modelId: string, signal?: AbortSignal): Promise<{ ok: boolean; message: string; ms: number }> {
  if (isKiloModelId(modelId)) return probeKiloModel(modelId)
  const started = Date.now()
  const session = await freeSession(`probe:${modelId}`)
  const headers = {
    ...gatewayHeaders({ session, project: session, accept: 'application/json' }),
    'content-type': 'application/json',
    accept: 'application/json',
  } as Record<string, string>
  const body: Record<string, unknown> = {
    model: modelId,
    stream: false,
    max_completion_tokens: 16,
    messages: [{ role: 'user', content: 'ping' }],
  }
  shapeChatBody(body)
  body.max_completion_tokens = 16
  if (signal?.aborted) return { ok: false, message: '已取消', ms: 0 }
  const res = await httpText({
    url: `${FREE_BASE}${freeEndpoint(modelId)}`,
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    timeout: 45000,
  })
  const ms = Date.now() - started
  if (res.status >= 400) return { ok: false, message: explainFreeError(res.status, res.text), ms }
  return { ok: true, message: `HTTP ${res.status} · ${ms} ms`, ms }
}
