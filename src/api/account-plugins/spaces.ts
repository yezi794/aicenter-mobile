import { Capacitor, registerPlugin } from '@capacitor/core'
import { pluginFor } from './catalog'
import { Notice, type Account } from './store'
import { storedEnabled } from '../ac/provider-flags'
type Target = Pick<Account, 'provider' | 'id'>
const native = registerPlugin<{
  capabilities(): Promise<{ available: boolean }>
  open(o: Target): Promise<void>
  clear(o: Target): Promise<void>
}>('AccountSpaces')
export async function supported() {
  if (Capacitor.getPlatform() !== 'android') return false
  try {
    return (await native.capabilities()).available
  } catch {
    return false
  }
}
export async function workspace(a: Account, action: 'open' | 'clear') {
  if (!pluginFor(a.provider)?.workspace) throw new Notice('此渠道仅提供官方外部入口。')
  if (action === 'open' && (!a.enabled || !storedEnabled(a.provider))) throw new Notice('账号或渠道已停用。')
  if (Capacitor.getPlatform() !== 'android' && action === 'clear') return
  try {
    await native[action]({ id: a.id, provider: a.provider })
  } catch {
    throw new Notice(
      action === 'clear'
        ? '尚未清除网页数据。请关闭独立网页，必要时重启应用后重试。'
        : '无法打开独立网页，请使用官方入口。',
    )
  }
}
