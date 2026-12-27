/**
 * 第三方 API 密钥管理：把外部网关地址 + Key 存在本机（Key 用 KeyStore 加密，同保险箱一套），
 * 可加备注、一键复制。放在「我的」页最底下。
 */
import { Preferences } from '@capacitor/preferences'
import { shallowRef } from 'vue'
import { openText, sealText } from './vault'

const KEY = 'aicenter.apikeys'

export interface ApiKeyEntry {
  id: string
  /** 名称，如「OpenAI 中转」「硅基流动」 */
  name: string
  /** 网关/接口地址 */
  baseUrl: string
  apiKey: string
  note: string
  createdAt: number
  updatedAt: number
}

interface StoredEntry extends Omit<ApiKeyEntry, 'apiKey'> {
  enc?: string
}

export const apiKeyEntries = shallowRef<ApiKeyEntry[]>([])
let loaded = false

async function persist(): Promise<void> {
  const items: StoredEntry[] = []
  for (const e of apiKeyEntries.value) {
    const { apiKey, ...rest } = e
    items.push(apiKey ? { ...rest, enc: await sealText(apiKey) } : { ...rest })
  }
  await Preferences.set({ key: KEY, value: JSON.stringify({ v: 1, items }) })
}

export async function loadApiKeys(): Promise<ApiKeyEntry[]> {
  if (loaded) return apiKeyEntries.value
  loaded = true
  try {
    const { value } = await Preferences.get({ key: KEY })
    if (!value) return apiKeyEntries.value
    const parsed = JSON.parse(value) as { items?: StoredEntry[] }
    const out: ApiKeyEntry[] = []
    for (const it of parsed.items ?? []) {
      let apiKey = ''
      if (it.enc) {
        try {
          apiKey = await openText(it.enc)
        } catch {
          apiKey = ''
        }
      }
      out.push({
        id: String(it.id ?? ''),
        name: String(it.name ?? ''),
        baseUrl: String(it.baseUrl ?? ''),
        apiKey,
        note: String(it.note ?? ''),
        createdAt: Number(it.createdAt) || Date.now(),
        updatedAt: Number(it.updatedAt) || Date.now(),
      })
    }
    apiKeyEntries.value = out
  } catch {
    apiKeyEntries.value = []
  }
  return apiKeyEntries.value
}

export async function addApiKey(input: { name: string; baseUrl: string; apiKey: string; note?: string }): Promise<ApiKeyEntry> {
  await loadApiKeys()
  const now = Date.now()
  const entry: ApiKeyEntry = {
    id: `ak_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name: input.name.trim() || '未命名',
    baseUrl: input.baseUrl.trim(),
    apiKey: input.apiKey.trim(),
    note: (input.note ?? '').trim(),
    createdAt: now,
    updatedAt: now,
  }
  apiKeyEntries.value = [entry, ...apiKeyEntries.value]
  await persist()
  return entry
}

export async function updateApiKey(
  id: string,
  patch: Partial<Pick<ApiKeyEntry, 'name' | 'baseUrl' | 'apiKey' | 'note'>>,
): Promise<void> {
  await loadApiKeys()
  apiKeyEntries.value = apiKeyEntries.value.map((e) =>
    e.id === id ? { ...e, ...patch, updatedAt: Date.now() } : e,
  )
  await persist()
}

export async function removeApiKey(id: string): Promise<void> {
  await loadApiKeys()
  apiKeyEntries.value = apiKeyEntries.value.filter((e) => e.id !== id)
  await persist()
}

/** 恢复备份：merge 只补新的（按 名称+地址+Key 判重），replace 先清空再整体还原。 */
export async function importApiKeys(
  entries: Array<Partial<ApiKeyEntry>>,
  mode: 'merge' | 'replace' = 'merge',
  preview = false,
): Promise<{ added: number; skipped: number }> {
  await loadApiKeys()
  if (!Array.isArray(entries)) throw new Error('Key 列表格式不符')
  const base = mode === 'replace' ? [] : [...apiKeyEntries.value]
  const seen = new Set(base.map((e) => `${e.name}\u0000${e.baseUrl}\u0000${e.apiKey}`))
  let added = 0
  let skipped = 0
  const now = Date.now()
  const next = [...base]
  for (const raw of entries) {
    // 与设置页一致：地址和 Key 同时为空属于空白占位项，不允许导入（防止 [{}] 被当成新增 Key 撑过覆盖校验）
    const baseUrl = String(raw?.baseUrl ?? '').trim()
    const apiKey = String(raw?.apiKey ?? '').trim()
    if (!baseUrl && !apiKey) {
      skipped += 1
      continue
    }
    const name = String(raw?.name ?? '').trim() || '未命名'
    const key = `${name}\u0000${baseUrl}\u0000${apiKey}`
    if (seen.has(key)) {
      skipped += 1
      continue
    }
    seen.add(key)
    next.push({
      id: `ak_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      baseUrl,
      apiKey,
      note: String(raw?.note ?? '').trim(),
      createdAt: Number(raw?.createdAt) || now,
      updatedAt: now,
    })
    added += 1
  }
  if (preview) return { added, skipped }
  apiKeyEntries.value = next
  await persist()
  return { added, skipped }
}
