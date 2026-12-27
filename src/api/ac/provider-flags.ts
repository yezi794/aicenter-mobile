/**
 * 渠道启停开关（`aicenter.provider.enabled`）。
 *
 * 历史原因这键以前只写 `localStorage`，而「加密还原点」按 Preferences 保护同名键，两边对不上。
 * 现在统一走这里：**读优先 Preferences、回退 localStorage，写两边都写**，老数据照样生效。
 */
import { Preferences } from '@capacitor/preferences'

const KEY = 'aicenter.provider.enabled'

let cache: Record<string, boolean> | null = null
let hydrating: Promise<void> | null = null

function readLocal(): Record<string, boolean> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, boolean>
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

/** 同步读（界面渲染要用）：没初始化过就先吃 localStorage 这份。 */
export function storedEnabled(id: string): boolean {
  if (!cache) cache = readLocal()
  return cache[id] !== false
}

export function enabledSnapshot(): Record<string, boolean> {
  if (!cache) cache = readLocal()
  return { ...cache }
}

/** 启动时把 Preferences 里那份（还原点可能改过）合并进来。 */
export async function hydrateProviderFlags(): Promise<void> {
  if (hydrating) return hydrating
  hydrating = (async () => {
    const local = readLocal()
    let remote: Record<string, boolean> | null = null
    try {
      const { value } = await Preferences.get({ key: KEY })
      const parsed = value ? (JSON.parse(value) as Record<string, boolean>) : null
      if (parsed && typeof parsed === 'object') remote = parsed
    } catch {
      remote = null
    }
    cache = { ...local, ...(remote ?? {}) }
    try {
      localStorage.setItem(KEY, JSON.stringify(cache))
    } catch {
      /* 存不下不影响当前会话 */
    }
    if (remote === null && Object.keys(local).length) {
      // localStorage 有、Preferences 没有：补一份，别让还原点保护不到它。
      try {
        await Preferences.set({ key: KEY, value: JSON.stringify(local) })
      } catch {
        /* ignore */
      }
    }
  })()
  return hydrating
}

export async function setProviderEnabled(id: string, on: boolean): Promise<void> {
  if (!cache) cache = readLocal()
  cache = { ...cache, [id]: on }
  const payload = JSON.stringify(cache)
  try {
    localStorage.setItem(KEY, payload)
  } catch {
    /* ignore */
  }
  try {
    await Preferences.set({ key: KEY, value: payload })
  } catch {
    /* ignore */
  }
}
