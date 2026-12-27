import { computed, shallowRef } from 'vue'
import { acOp } from './ac/post'
import { storedEnabled, hydrateProviderFlags } from './ac/provider-flags'
import { refreshBalances, vaultItems, type VaultItem } from './vault'
import { describeParts } from './loomy-points'

const running = shallowRef<Set<string>>(new Set())
const jobs = new Map<string, Promise<string>>()
export const checking = (id: string) => running.value.has(id)
export const loomyBusy = computed(() => running.value.size > 0)

export function loomyDetail(a: VaultItem) {
  const b = a.balance
  if (a.provider !== 'loomy' || !b || b.status === 'imported') return ''
  if (checking(a.id)) return '正在核对官网积分…'
  const pieces = describeParts(b.parts)
  // 旧版本的 message 可能包含供应商返回原文，不在新区域展示。
  return [pieces, b.status === 'ok' ? '' : b.loomyChecked === true ? b.message : '余额待核实，请刷新']
    .filter(Boolean)
    .join(' · ')
}

export function checkLoomy(id: string): Promise<string> {
  const existing = jobs.get(id)
  if (existing) return existing
  running.value = new Set(running.value).add(id)
  const task = acOp(async () => {
    await hydrateProviderFlags()
    const a = vaultItems.value.find((x) => x.id === id && x.provider === 'loomy')
    if (!a) return '该账号已变化，未查询'
    if (!storedEnabled('loomy') || a.enabled === false) return '账号或渠道已停用，未查询'
    if (a.broken || a.kind === 'draft') return '账号不可用，请先核对登录状态'
    const out = await refreshBalances([id])
    return out.lines.some((l) => l.id === id && l.provider === 'loomy')
      ? ''
      : '本次查询未更新，账号可能已变化'
  })
    .catch(() => '查询或本机保存未完成，请稍后刷新')
    .finally(() => {
      jobs.delete(id)
      const next = new Set(running.value)
      next.delete(id)
      running.value = next
    })
  jobs.set(id, task)
  return task
}
