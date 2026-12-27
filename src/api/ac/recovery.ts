/**
 * 加密还原点：动备份之前先把「会被覆盖的几项 Preferences」整体封存，失败就回滚。
 *
 * 顺序（顺序错了就不叫保护）：
 *  1. 等前台操作排空（`ready()`，避免签到/对账写一半被覆盖）；
 *  2. 读全部受保护键 → 序列化 → `seal()` 加密 → 写 `aicenter.restore.pending.v1`；
 *  3. `apply()` 落地；成功则删标记；
 *  4. 失败则回滚内存 → 用标记里的密文逐项还原 → 还原成功删标记，失败则留标记等重启续回滚。
 * 启动时 `recover()` 扫这个标记：上次崩在回滚中间，这一次开机先补完。
 */
export interface PrefsLike {
  get(o: { key: string }): Promise<{ value: string | null }>
  set(o: { key: string; value: string }): Promise<void>
  remove(o: { key: string }): Promise<void>
}

const MARK = 'aicenter.restore.pending.v1'

/** 旧版还原点固定这 9 个键（老标记只有 rows 没有 keys，按这个顺序还原）。 */
export const LEGACY_FIELDS = [
  'vault.items',
  'aicenter.apikeys',
  'aicenter.ofm',
  'aicenter.ofm.panel',
  'aicenter.ofm.pick',
  'aicenter.ofm.eac',
  'aicenter.provider.enabled',
  'aicenter.channels',
  'aicenter.ofm.usage',
]

export const fields = [
  ...LEGACY_FIELDS,
  'aicenter.usage.ledger',
  'aicenter.chat.v1',
]

export let restoring = false

async function read(p: PrefsLike, key: string): Promise<string | null> {
  return (await p.get({ key })).value ?? null
}

async function put(p: PrefsLike, key: string, value: string | null): Promise<void> {
  return value == null ? p.remove({ key }) : p.set({ key, value })
}

export async function recover(p: PrefsLike, open: (sealed: string) => Promise<string>): Promise<boolean> {
  const saved = await read(p, MARK)
  if (!saved) return false
  const state = JSON.parse(await open(saved)) as { v?: number; keys?: string[]; rows?: unknown[] }
  if (!state || !Array.isArray(state.rows) || !state.rows.every((x) => x === null || typeof x === 'string'))
    throw new Error('恢复保护记录无法读取')
  let keys: string[]
  if (state.v === 2 && Array.isArray(state.keys) && state.keys.length === state.rows.length) {
    keys = state.keys.filter((k) => typeof k === 'string' && fields.includes(k))
  } else if (state.v === 1 && state.rows.length === LEGACY_FIELDS.length) {
    // 老版本写下的 9 键标记：按 LEGACY_FIELDS 还原，不会因新加了键而永远回滚不了
    keys = LEGACY_FIELDS.slice()
  } else {
    throw new Error('恢复保护记录无法读取（格式或键数不匹配）')
  }
  for (const [i, k] of keys.entries()) {
    const value = state.rows[state.keys ? state.keys.indexOf(k) : i] as string | null
    if ((await read(p, k)) !== value) await put(p, k, value)
    if ((await read(p, k)) !== value) throw new Error('回滚校验未通过')
  }
  await p.remove({ key: MARK })
  return true
}

export interface TxnOptions<T> {
  prefs: PrefsLike
  seal: (plain: string) => Promise<string>
  open: (sealed: string) => Promise<string>
  apply: () => Promise<T>
  rollback?: () => void | Promise<void>
  ready?: () => Promise<void>
}

export async function transaction<T>({
  prefs,
  seal,
  open,
  apply,
  rollback = () => undefined,
  ready = async () => undefined,
}: TxnOptions<T>): Promise<T> {
  if (restoring) throw new Error('正在恢复，请稍候')
  restoring = true
  try {
    await ready()
    if (await read(prefs, MARK)) throw new Error('上一次还原未完成，请重启应用')
    const rows = await Promise.all(fields.map((k) => read(prefs, k)))
    const data = JSON.stringify({ v: 2, keys: [...fields], rows })
    const sealed = await seal(data)
    if (!sealed || sealed === data || (await open(sealed)) !== data) throw new Error('无法建立还原点')
    await prefs.set({ key: MARK, value: sealed })
    if ((await read(prefs, MARK)) !== sealed) throw new Error('还原点写入失败')
    try {
      const out = await apply()
      await prefs.remove({ key: MARK })
      return out
    } catch {
      // 先持久化回滚并逐项校验落盘成功，再刷新内存快照与账本缓存；
      // 顺序反了会让内存里的临时数据在下一笔写入时把已恢复原数据盖掉。
      try {
        if (!(await recover(prefs, open))) throw new Error()
      } catch {
        throw new Error('还原中断，已保留恢复标记。停止写入并重启应用以继续回滚')
      }
      await rollback?.()
      throw new Error('恢复未完成，原数据已回滚')
    }
  } finally {
    restoring = false
  }
}

export function previewText(
  x: {
    vaultAdded: number
    vaultSkipped: number
    keysAdded?: number
    keysSkipped?: number
    prefsRestored?: number
    prefsRemoved?: number
    snapshots?: number
    credsAdded?: number
    draftsAdded?: number
    prefsPreserved?: number
    full?: boolean
    source?: string
  },
  mode: 'merge' | 'replace',
): string {
  const lines = [
    mode === 'replace' ? '覆盖还原预览' : '合并预览',
    ...(x.source ? ['来源：' + x.source] : []),
    '账号新增 ' + x.vaultAdded + (x.credsAdded != null || x.draftsAdded != null ? `（有效凭据账号 ${x.credsAdded ?? 0} · 合法草稿 ${x.draftsAdded ?? 0}）` : '') + ' · 重复/空白/残缺跳过 ' + x.vaultSkipped,
    '第三方 Key 有效新增 ' + (x.keysAdded || 0) + ' · 重复或空白跳过 ' + (x.keysSkipped || 0),
    '写入设置 ' + (x.prefsRestored || 0) + ' · 移除设置 ' + (x.prefsRemoved || 0) + (x.prefsPreserved ? ' · 导出失败保留本机 ' + x.prefsPreserved : ''),
    '余额快照 ' + (x.snapshots || 0) + ' 项，导入后需刷新',
  ]
  if (mode === 'replace') lines.push('将替换现有账号池' + (x.full ? '、第三方 Key 与相关设置' : '') + '。')
  return lines.join('\n')
}
