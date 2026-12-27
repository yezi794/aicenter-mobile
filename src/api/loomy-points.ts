/** 只解析本工程原有 Loomy 摘要字段。不扫描流水、图表或任意嵌套数字。 */
export interface LoomyParts {
  longTerm: number | null
  today: number | null
  available: number | null
}
export type LoomyResult = {
  status: 'ok' | 'unknown' | 'fail'
  amount?: number
  parts?: LoomyParts
  message: string
}
const valid = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)
function point(v: unknown) {
  if (valid(v)) return v
  if (typeof v !== 'string') return null
  const t = v.trim()
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(t)) return null
  const n = Number(t.replace(/,/g, ''))
  return valid(n) ? n : null
}
export function describeParts(p?: LoomyParts) {
  if (!p) return ''
  const format = (n: number) => n.toLocaleString('zh-CN', { maximumFractionDigits: 6 })
  return [
    valid(p.longTerm) ? '长期积分 ' + format(p.longTerm) : '',
    valid(p.today) ? '今日可用积分 ' + format(p.today) : '',
  ]
    .filter(Boolean)
    .join(' · ')
}
export function parseLoomy(status: number, doc: unknown): LoomyResult {
  const fail = (message: string): LoomyResult => ({ status: 'fail', message })
  if (status === 401 || status === 403) return fail('余额查询未获授权，请核对账号及权限')
  if (status === 429) return fail('查询过于频繁，请稍后再试')
  if (status < 200 || status >= 300) return fail('余额服务暂不可用')
  if (!record(doc)) return fail('余额服务未返回有效数据')
  if (
    doc.success === false ||
    doc.ok === false ||
    (doc.code != null && !['0', '000000', '200'].includes(String(doc.code)))
  )
    return fail('余额服务未确认本次查询')
  const d = doc.data !== undefined ? doc.data : doc.result !== undefined ? doc.result : doc
  if (!record(d)) return { status: 'unknown', message: '余额摘要为空' }
  let invalid = false
  const read = (...names: string[]) => {
    let found: number | null = null
    for (const k of names) {
      if (!Object.prototype.hasOwnProperty.call(d, k) || d[k] == null) continue
      const v = point(d[k])
      if (v === null || (found !== null && found !== v)) invalid = true
      else found = v
    }
    return found
  }
  const longTerm = read('balance', 'longTermPoints', 'longTerm')
  const today = read('dailyBalance', 'todayAvailablePoints', 'todayAvailable', 'dailyPoints', 'todayPoints')
  const available = read('availableBalance', 'totalAvailable')
  const parts = { longTerm, today, available }
  if (invalid) return { status: 'unknown', message: '积分字段无效或不一致，请在官网核对' }
  const sum = longTerm !== null && today !== null ? Number((longTerm + today).toFixed(6)) : null
  if (sum !== null && (!valid(sum) || (available !== null && Math.abs(sum - available) > 0.000001))) {
    return { status: 'unknown', parts, message: '官网分项和可用总额不一致，暂不计入合计' }
  }
  // availablePoints 可能是分项，total 可能是记录数。都不能单独当作总余额。
  const amount = available ?? sum
  if (amount === null)
    return {
      status: 'unknown',
      parts,
      message: describeParts(parts) ? '只返回部分积分，总额待核实' : '未返回明确积分字段',
    }
  return { status: 'ok', amount, parts, message: describeParts(parts) || '已取得可用积分总额' }
}
