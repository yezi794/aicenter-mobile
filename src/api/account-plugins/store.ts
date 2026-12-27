import { pluginFor } from './catalog'

export class Notice extends Error {}
export interface Account {
  id: string
  provider: string
  alias: string
  model: string
  enabled: boolean
  version: number
  hasKey: boolean
}
type Row = Omit<Account, 'hasKey'> & { sealed?: string }
export interface StoragePorts {
  read: () => Promise<string | null>
  write: (s: string) => Promise<void>
  uid: () => string
  seal: (s: string) => Promise<string>
  unseal: (s: string) => Promise<string>
}
function view(row: Row): Account {
  const { id, provider, alias, model, enabled, version } = row
  return { id, provider, alias, model, enabled, version, hasKey: !!row.sealed }
}
function safeLabel(s: unknown, max: number, empty = false): s is string {
  return (
    typeof s === 'string' &&
    (empty || !!s) &&
    s.length <= max &&
    s.trim() === s &&
    !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|^(?:sk-|Bearer |AIza|ms-|enc:v1:)/i.test(s)
  )
}
function valid(row: Row) {
  const p = pluginFor(row?.provider)
  return (
    !!p &&
    typeof row.id === 'string' &&
    /^plug-[a-f0-9]{32}$/.test(row.id) &&
    safeLabel(row.alias, 40) &&
    safeLabel(row.model, 180, true) &&
    typeof row.enabled === 'boolean' &&
    Number.isSafeInteger(row.version) &&
    row.version > 0 &&
    (p.api || !row.model) &&
    (row.sealed === undefined ||
      (p.api && row.model && typeof row.sealed === 'string' && /^enc:v1:[a-zA-Z0-9+/=]+$/.test(row.sealed)))
  )
}
const validKey = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9._~+/=-]{8,4096}$/.test(s)
export function createStore(port: StoragePorts) {
  let queue = Promise.resolve()
  function serial<T>(run: () => Promise<T>) {
    const result = queue.then(run)
    queue = result.then(
      () => {},
      () => {},
    )
    return result
  }
  async function read(): Promise<Row[]> {
    const raw = await port.read()
    if (raw === null) return []
    try {
      const list: Row[] = JSON.parse(raw)
      if (Array.isArray(list) && list.every(valid) && new Set(list.map((x) => x.id)).size === list.length)
        return list
    } catch {
      /* 损坏时禁止覆盖 */
    }
    throw new Notice('插件账号数据异常，已停止写入。请先保留原数据。')
  }
  function find(rows: Row[], ref: Account) {
    const row = rows.find((x) => x.id === ref.id && x.provider === ref.provider && x.version === ref.version)
    if (!row) throw new Notice('账号已变化，请重新打开。')
    return row
  }
  async function write(rows: Row[]) {
    if (!rows.every(valid) || new Set(rows.map((x) => x.id)).size !== rows.length)
      throw new Notice('账号信息无效，未覆盖原数据。')
    await port.write(JSON.stringify(rows))
    return rows.map(view)
  }
  return {
    list: () => serial(async () => (await read()).map(view)),
    save: (provider: string, alias: string, model: string, key: string, ref?: Account) =>
      serial(async () => {
        const rows = await read(),
          old = ref ? find(rows, ref) : undefined
        const plugin = pluginFor(provider)
        if (!plugin || (old && old.provider !== provider) || (!plugin.api && (key || model)))
          throw new Notice('渠道与账号类型不匹配。')
        if (!safeLabel(alias, 40) || !safeLabel(model, 180, true))
          throw new Notice('检查别名和模型 ID，不要在这里填密钥。')
        if (
          rows.some(
            (x) => x.provider === provider && x.id !== old?.id && x.alias.toLowerCase() === alias.toLowerCase(),
          )
        )
          throw new Notice('本渠道已使用这个别名。')
        if (
          (key || old?.sealed) &&
          (!model || /\s/.test(model) || (provider === 'cline' && !/^cline-pass\/.+/.test(model)))
        )
          throw new Notice('请填写正确的完整模型 ID。')
        const row: Row = old
          ? { ...old, alias, model, version: old.version + 1 }
          : { id: port.uid(), provider, model, alias, enabled: true, version: 1 }
        if (key) {
          if (!validKey(key) || alias.includes(key) || model.includes(key))
            throw new Notice('请仅在密钥栏填入个人 API Key。')
          const sealed = await port.seal(JSON.stringify({ purpose: 'model-api-v1', id: row.id, provider, key }))
          if (!sealed || !sealed.startsWith('enc:v1:') || sealed.includes(key))
            throw new Notice('加密失败，未保存。')
          row.sealed = sealed
        }
        return write([row, ...rows.filter((x) => x.id !== row.id)])
      }),
    change: (ref: Account, action: 'toggle' | 'remove' | 'forget') =>
      serial(async () => {
        const rows = await read(),
          row = find(rows, ref)
        if (action === 'remove') return write(rows.filter((x) => x !== row))
        if (action === 'toggle') row.enabled = !row.enabled
        else if (action === 'forget') delete row.sealed
        else throw new Notice('操作无效。')
        row.version++
        return write(rows)
      }),
    useKey: <T>(ref: Account, run: (account: Account, key: string) => Promise<T>) =>
      serial(async () => {
        const row = find(await read(), ref)
        if (!row.enabled || !row.sealed || !pluginFor(row.provider)?.api) throw new Notice('账号停用或未配置 API。')
        let key: string
        try {
          const payload = JSON.parse(await port.unseal(row.sealed))
          if (
            payload?.id !== row.id ||
            payload.provider !== row.provider ||
            payload.purpose !== 'model-api-v1' ||
            !validKey(payload.key)
          )
            throw Error()
          key = payload.key
        } catch {
          throw new Notice('无法解密或账号不符。已保留密文，请重新配置。')
        }
        return run(view(row), key)
      }),
  }
}
