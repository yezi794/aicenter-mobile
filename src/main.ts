import { createApp } from 'vue'
import { Preferences } from '@capacitor/preferences'
import { loadHubConfig } from './api/client'
import { installBackHandler } from './back'
import { installSchedulerHooks, watchdogCatchUp } from './api/keepalive'
import { recover } from './api/ac/recovery'
import { openText } from './api/vault'
import App from './App.vue'
import RecoveryGate from './components/RecoveryGate.vue'
import router from './router'
import './style.css'

const THEME_KEY = 'ui.theme'

/** 先把主题贴到 <html> 上，避免启动闪一下深色、切浅色后底部还残留深色。 */
async function applySavedTheme(): Promise<void> {
  let theme = 'dark'
  try {
    const { value } = await Preferences.get({ key: THEME_KEY })
    if (value === 'light' || value === 'dark') theme = value
  } catch {
    theme = 'dark'
  }
  document.documentElement.setAttribute('data-theme', theme)
}

/**
 * 开机第一件事：上次备份恢复若崩在回滚中间，先按还原点把数据补回去；
 * 截屏/后台遮挡已按用户要求关闭，均不联网。
 */
async function boot() {
  await applySavedTheme()
  const prefs = {
    get: (o: { key: string }) => Preferences.get(o),
    set: (o: { key: string; value: string }) => Preferences.set(o),
    remove: (o: { key: string }) => Preferences.remove(o),
  }
  let mounted = false
  const mountMain = (): void => {
    if (mounted) return
    mounted = true
    void loadHubConfig().catch(() => undefined)
    installBackHandler(router)
    installSchedulerHooks()
    createApp(App).use(router).mount('#app')
    void watchdogCatchUp().catch(() => undefined)
  }
  try {
    await recover(prefs, openText)
    mountMain()
  } catch (e) {
    // 启动补回滚失败：绝不静默吞掉继续跑，挂载保护页暂停普通写入
    const msg = e instanceof Error ? e.message : String(e)
    createApp(RecoveryGate, { message: msg, onRecovered: mountMain }).mount('#app')
  }
}

void boot()
