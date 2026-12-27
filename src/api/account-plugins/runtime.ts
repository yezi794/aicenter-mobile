import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { Preferences } from '@capacitor/preferences'
import { VaultNative } from '../native-secret'
import { recordUsage } from '../usage-ledger'
import { acOp } from '../ac/post'
import { storedEnabled } from '../ac/provider-flags'
import { createStore, Notice, type Account } from './store'
import { askOnce } from './client'

const key = 'aicenter.plugins.profiles.v1'
export const nativeKeys = Capacitor.getPlatform() === 'android' && !!VaultNative
function bridge() {
  if (!nativeKeys || !VaultNative) throw new Notice('请在 Android 原生版本配置密钥。')
  return VaultNative
}
const store = createStore({
  read: async () => (await Preferences.get({ key })).value,
  write: async (value) => {
    await Preferences.set({ key, value })
  },
  uid: () =>
    'plug-' +
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join(''),
  seal: async (plain) => (await bridge().encrypt({ plain })).token,
  unseal: async (token) => {
    const r = await bridge().decrypt({ token })
    if (!r.ok) throw Error()
    return r.plain
  },
})
export const profiles = {
  list: store.list,
  save: (...args: Parameters<typeof store.save>) => acOp(() => store.save(...args)),
  change: (...args: Parameters<typeof store.change>) => acOp(() => store.change(...args)),
}
const sending = new Set<string>()
export async function send(ref: Account, question: string) {
  if (sending.has(ref.id)) throw new Notice('这个账号有请求正在进行。')
  sending.add(ref.id)
  try {
    return await acOp(() =>
      store.useKey(ref, async (a, secret) => {
        if (!nativeKeys || !storedEnabled(a.provider)) throw new Notice('请检查平台或渠道开关。')
        return askOnce(a, secret, question, (o) => CapacitorHttp.request(o), recordUsage)
      }),
    )
  } finally {
    sending.delete(ref.id)
  }
}
