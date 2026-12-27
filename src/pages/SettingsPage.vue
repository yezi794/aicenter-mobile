<script setup lang="ts">
/**
 * 我的：保活补签 / 外观 / 本机数据 / 诊断 / 免责声明 / 关于，
 * 以及页面最底部的「第三方 API 密钥管理」（网关地址 + 密钥 + 备注，密钥加密存本机）。
 */
import { onMounted, reactive, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { PROVIDERS } from '@/api/providers'
import { Preferences } from '@capacitor/preferences'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { clearVault, loadVault, vaultCount } from '@/api/vault'
import {
  catchUpCheckin,
  retryFailedCatchUp,
  configureKeepAlive,
  keepAliveStatus,
  lastCatchUp,
  openBatterySettings,
  type CatchUpResult,
  type KeepAliveStatus,
} from '@/api/keepalive'
import {
  addApiKey,
  apiKeyEntries,
  loadApiKeys,
  removeApiKey,
  updateApiKey,
  type ApiKeyEntry,
} from '@/api/apikeys'

const APP_VERSION = '3.5.2'
const THEME_KEY = 'ui.theme'

const router = useRouter()
const route = useRoute()

type Theme = 'dark' | 'light'
const theme = ref<Theme>('dark')
const infoMsg = ref('')
const errorMsg = ref('')
const vaultTotal = ref(0)

/* 保活 */
const keep = ref<KeepAliveStatus | null>(null)
const keepBusy = ref(false)
const keepTime = ref('08:30')
const keepResult = ref<CatchUpResult | null>(null)

/* 打赏 */
const showDonate = ref(false)
const donatePay = ref<'wechat' | 'alipay'>('wechat')

/* 诊断 */
const crashText = ref('')

/* 第三方 API 密钥 */
const showAdd = ref(false)
/** `?apiFor=<渠道id>`：从「添加账号 → 官方入口」跳进来，直接展开填 Key 的表单。 */
const apiFor = ref('')
const form = reactive({ name: '', baseUrl: '', apiKey: '', note: '' })
const editingId = ref('')
const editNote = reactive<Record<string, string>>({})
const showKeyId = ref('')

function flash(m: string) {
  infoMsg.value = m
  errorMsg.value = ''
}

function fail(e: unknown) {
  errorMsg.value = e instanceof Error ? e.message : String(e)
}

function timeText(hour: number, minute: number): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(hour)}:${p(minute)}`
}

async function loadKeep() {
  try {
    const st = await keepAliveStatus()
    keep.value = st
    keepTime.value = timeText(st.hour, st.minute)
    keepResult.value = await lastCatchUp()
  } catch {
    keep.value = null
  }
}

async function saveKeep(patch: { enabled?: boolean; guard?: boolean; time?: string }) {
  keepBusy.value = true
  errorMsg.value = ''
  try {
    const [h, m] = (patch.time ?? keepTime.value).split(':')
    const st = await configureKeepAlive({
      enabled: patch.enabled ?? keep.value?.enabled ?? true,
      guard: patch.guard ?? keep.value?.guard ?? true,
      hour: Number(h) || 0,
      minute: Number(m) || 0,
    })
    keep.value = st
    keepTime.value = timeText(st.hour, st.minute)
    flash('保活设置已保存')
  } catch (e) {
    fail(e)
  } finally {
    keepBusy.value = false
  }
}

async function allowBattery() {
  try {
    await openBatterySettings()
  } catch (e) {
    fail(e)
  }
}

async function runRetryFailed() {
  keepBusy.value = true
  try {
    keepResult.value = await retryFailedCatchUp()
    flash('已重试上次失败项')
  } catch (e) {
    fail(e)
  } finally {
    keepBusy.value = false
  }
}

async function runCatchUpNow() {
  keepBusy.value = true
  try {
    keepResult.value = await catchUpCheckin()
    flash('已执行一次补签')
  } catch (e) {
    fail(e)
  } finally {
    keepBusy.value = false
  }
}

/* 外观 */
async function applyTheme(t: Theme) {
  theme.value = t
  document.documentElement.setAttribute('data-theme', t)
  try {
    await Preferences.set({ key: THEME_KEY, value: t })
  } catch {
    /* ignore */
  }
}

/* 数据 */
async function wipeVault() {
  const ok = window.confirm('清空本机保险箱里的全部账号与凭据？不可恢复（建议先在「备份」页导出）。')
  if (!ok) return
  await clearVault()
  await loadVault()
  vaultTotal.value = vaultCount()
  flash('已清空本机账号')
}

/* 诊断：读取上次闪退日志（原生 DiagnosticsPlugin） */
interface DiagnosticsPlugin {
  lastCrash(): Promise<{ text?: string }>
  clearCrash(): Promise<void>
}
const Diagnostics = Capacitor.isNativePlatform() ? registerPlugin<DiagnosticsPlugin>('Diagnostics') : null

async function loadCrash() {
  crashText.value = ''
  if (!Diagnostics) return
  try {
    const r = await Diagnostics.lastCrash()
    crashText.value = r?.text || ''
  } catch {
    crashText.value = ''
  }
}

async function clearCrash() {
  try {
    await Diagnostics?.clearCrash()
    crashText.value = ''
    flash('已清除崩溃日志')
  } catch (e) {
    fail(e)
  }
}

/* 第三方 API 密钥管理 */
async function saveKey() {
  if (!form.name.trim()) {
    errorMsg.value = '先给这个密钥起个名字（如：OpenAI 中转）'
    return
  }
  if (!form.apiKey.trim() && !form.baseUrl.trim()) {
    errorMsg.value = '网关地址和密钥至少填一个'
    return
  }
  try {
    if (editingId.value) {
      await updateApiKey(editingId.value, {
        name: form.name.trim(),
        baseUrl: form.baseUrl.trim(),
        apiKey: form.apiKey.trim(),
        note: form.note.trim(),
      })
      flash('已更新')
    } else {
      await addApiKey({ name: form.name.trim(), baseUrl: form.baseUrl.trim(), apiKey: form.apiKey.trim(), note: form.note.trim() })
      flash('已加密保存到本机')
    }
    form.name = ''
    form.baseUrl = ''
    form.apiKey = ''
    form.note = ''
    editingId.value = ''
    showAdd.value = false
  } catch (e) {
    fail(e)
  }
}

function startAdd() {
  editingId.value = ''
  form.name = ''
  form.baseUrl = ''
  form.apiKey = ''
  form.note = ''
  showAdd.value = !showAdd.value
}

function startEdit(e: ApiKeyEntry) {
  editingId.value = e.id
  form.name = e.name
  form.baseUrl = e.baseUrl
  form.apiKey = e.apiKey
  form.note = e.note
  showAdd.value = true
}

function cancelEdit() {
  editingId.value = ''
  form.name = ''
  form.baseUrl = ''
  form.apiKey = ''
  form.note = ''
  showAdd.value = false
}

async function saveNote(e: ApiKeyEntry) {
  await updateApiKey(e.id, { note: (editNote[e.id] ?? e.note).trim() })
  flash('备注已保存')
}

async function delKey(e: ApiKeyEntry) {
  if (!window.confirm(`删除「${e.name}」的地址与密钥？不可恢复。`)) return
  await removeApiKey(e.id)
  flash('已删除')
}

async function copyText(text: string, what: string) {
  if (!text) {
    flash(`没有${what}可复制`)
    return
  }
  try {
    await navigator.clipboard.writeText(text)
    flash(`已复制${what}`)
  } catch {
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      document.body.removeChild(ta)
      flash(`已复制${what}`)
    } catch {
      flash('复制失败，长按文本手动复制')
    }
  }
}

onMounted(async () => {
  try {
    const { value } = await Preferences.get({ key: THEME_KEY })
    theme.value = value === 'light' ? 'light' : 'dark'
  } catch {
    theme.value = 'dark'
  }
  document.documentElement.setAttribute('data-theme', theme.value)
  await loadVault()
  vaultTotal.value = vaultCount()
  await loadKeep()
  await loadApiKeys()
  await loadCrash()
  for (const e of apiKeyEntries.value) editNote[e.id] = e.note

  /* 从官方入口点「管理自己的 API Key」跳进来：展开表单、预填渠道名、滚到 Key 区。 */
  const want = String(route.query.apiFor ?? '')
  if (want) {
    const src = PROVIDERS.find((p) => p.id === want)
    if (src) {
      apiFor.value = src.id
      showAdd.value = true
      if (!form.name) form.name = src.name
      await new Promise((r) => setTimeout(r, 60))
      document.querySelector('.apikeys')?.scrollIntoView({ block: 'start' })
    }
  }
})
</script>

<template>
  <div class="sh-page">
    <header class="sh-card hero">
      <div class="hrow">
        <div class="logo">AI</div>
        <div class="hmain">
          <h1 class="sh-title">AI 聚合中心</h1>
          <p class="sh-sub">v{{ APP_VERSION }} · 单机版 · 本机 KeyStore 加密 · 共 {{ vaultTotal }} 个账号</p>
        </div>
        <span class="sh-pill ok">本机运行</span>
      </div>
      <div class="links">
        <button class="sh-btn" @click="router.push('/gateway')">本机网关</button>
        <button class="sh-btn" @click="router.push('/usage')">用量</button>
        <button class="sh-btn" @click="router.push('/backup')">备份</button>
        <button class="sh-btn" @click="router.push('/checkin')">签到提醒</button>
      </div>
      <p v-if="infoMsg" class="sh-note ok">{{ infoMsg }}</p>
      <p v-if="errorMsg" class="sh-note bad">{{ errorMsg }}</p>
    </header>

    <section class="sh-card">
      <div class="crow">
        <div>
          <h2 class="sh-title sm">保活与自动补签</h2>
          <p class="sh-sub">前台服务 + 闹钟 + 看门狗；到点自动补签一次</p>
        </div>
        <span class="sh-pill" :class="keep?.enabled ? 'ok' : ''">{{ keep?.enabled ? '已开启' : '未开启' }}</span>
      </div>
      <div v-if="keep" class="kv">
        <div class="krow"><span>启用保活</span><button class="sh-switch" :class="{ on: keep.enabled }" :disabled="keepBusy" @click="saveKeep({ enabled: !keep.enabled })"></button></div>
        <div class="krow"><span>看门狗守护</span><button class="sh-switch" :class="{ on: keep.guard }" :disabled="keepBusy" @click="saveKeep({ guard: !keep.guard })"></button></div>
        <div class="krow">
          <span>每日补签时间</span>
          <input v-model="keepTime" class="sh-input ktime" type="time" />
          <button class="sh-btn" :disabled="keepBusy" @click="saveKeep({ time: keepTime })">保存</button>
        </div>
      </div>
      <p v-else class="sh-sub" style="margin-top: 8px">当前环境不支持保活（仅 Android App 可用）。</p>
      <p v-if="keepResult" class="sh-sub" style="margin-top: 8px">
        上次补签：{{ new Date(keepResult.at).toLocaleString(undefined, { hour12: false }) }} ·
        {{ keepResult.message || `已查 ${keepResult.checked} 个，领取 ${keepResult.claimed} 个，失败 ${keepResult.failed} 个` }}
      </p>
      <div v-if="keepResult && keepResult.failed > 0" class="mt">
        <button class="sh-btn primary block" :disabled="keepBusy" @click="runRetryFailed">重试上次失败的 {{ keepResult.failed }} 个账号</button>
      </div>
      <div class="dual mt">
        <button class="sh-btn" :disabled="keepBusy" @click="runCatchUpNow">立即补签一次</button>
        <button class="sh-btn" @click="allowBattery">电池优化白名单</button>
      </div>
    </section>

    <section class="sh-card">
      <h2 class="sh-title sm">外观</h2>
      <div class="dual mt">
        <button class="sh-btn" :class="{ primary: theme === 'dark' }" @click="applyTheme('dark')">深色（默认）</button>
        <button class="sh-btn" :class="{ primary: theme === 'light' }" @click="applyTheme('light')">浅色</button>
      </div>
    </section>

    <section class="sh-card">
      <h2 class="sh-title sm">数据与诊断</h2>
      <div class="dual mt">
        <button class="sh-btn" @click="router.push('/backup')">导出 / 导入备份</button>
        <button class="sh-btn danger" @click="wipeVault">清空本机账号</button>
      </div>
      <div class="crash">
        <div class="crow">
          <div>
            <div class="ctitle">上次闪退日志</div>
            <p class="sh-sub">App 崩溃时会自动记下原因，方便排查</p>
          </div>
          <button class="sh-btn ghost" @click="loadCrash">刷新</button>
        </div>
        <pre v-if="crashText" class="crashbox">{{ crashText }}</pre>
        <p v-else class="sh-sub" style="margin-top: 6px">没有崩溃记录，一切正常。</p>
        <button v-if="crashText" class="sh-btn block mt" @click="clearCrash">清除日志</button>
      </div>
    </section>

    <section class="sh-card">
      <button class="linkrow" @click="router.push('/disclaimer')">
        <span>免责声明</span>
        <span class="chev">›</span>
      </button>
      <button class="linkrow" @click="router.push('/account-plugins')"><span>账号插件</span><span class="chev">›</span></button>
      <button class="linkrow" @click="router.push('/login-guide')">
        <span>应用内登录 / 抓 Cookie 说明</span>
        <span class="chev">›</span>
      </button>
    </section>

    <section class="sh-card donate">
      <div class="crow">
        <div>
          <h2 class="sh-title sm">打赏作者</h2>
          <p class="sh-sub">这个 App 不收任何费用，觉得好用可以请作者喝杯咖啡 ☕</p>
        </div>
        <button class="sh-btn" @click="showDonate = !showDonate">{{ showDonate ? '收起' : '打赏' }}</button>
      </div>
      <div v-if="showDonate" class="donate-body">
        <div class="dual">
          <button class="sh-btn" :class="{ primary: donatePay === 'wechat' }" @click="donatePay = 'wechat'">微信</button>
          <button class="sh-btn" :class="{ primary: donatePay === 'alipay' }" @click="donatePay = 'alipay'">支付宝</button>
        </div>
        <img
          class="qr"
          :src="donatePay === 'wechat' ? '/donate-qr-wechat.png' : '/donate-qr-alipay.png'"
          :alt="donatePay === 'wechat' ? '微信打赏码' : '支付宝打赏码'"
        />
        <p class="sh-sub" style="text-align: center">长按图片保存，或直接扫上面这个码</p>
      </div>
    </section>

    <!-- 最底部：第三方 API 密钥管理 -->
    <section class="sh-card apikeys">
      <div class="crow">
        <div>
          <h2 class="sh-title sm">第三方 API 密钥管理</h2>
          <p class="sh-sub">保管别人家的网关地址与密钥，可写备注；密钥用 KeyStore 加密只存本机</p>
        </div>
        <button class="sh-btn primary" @click="startAdd">{{ showAdd && !editingId ? '收起' : '＋ 添加' }}</button>
      </div>

      <div v-if="showAdd" class="keyform">
        <input v-model="form.name" class="sh-input" placeholder="名称，如：OpenAI 中转 / 硅基流动" />
        <input v-model="form.baseUrl" class="sh-input" placeholder="网关地址，如 https://api.example.com/v1" />
        <input v-model="form.apiKey" class="sh-input" :type="showKeyId === '__form__' ? 'text' : 'password'" placeholder="API Key（sk-…）" />
        <button class="sh-btn block" style="padding: 7px" @click="showKeyId = showKeyId === '__form__' ? '' : '__form__'">
          {{ showKeyId === '__form__' ? '隐藏密钥' : '显示密钥' }}
        </button>
        <textarea v-model="form.note" class="sh-input ta" rows="2" placeholder="备注（可选）：用途、额度、到期时间…"></textarea>
        <div class="dual">
          <button class="sh-btn primary" @click="saveKey">{{ editingId ? '保存修改' : '加密保存' }}</button>
          <button class="sh-btn ghost" @click="cancelEdit">取消</button>
        </div>
      </div>

      <ul v-if="apiKeyEntries.length" class="klist">
        <li v-for="e in apiKeyEntries" :key="e.id" class="kitem">
          <div class="ktop">
            <span class="kname">{{ e.name }}</span>
            <span class="sh-pill ok">已加密</span>
          </div>
          <div class="kline">
            <span class="klabel">地址</span>
            <span class="kval">{{ e.baseUrl || '（未填）' }}</span>
          </div>
          <div class="kline">
            <span class="klabel">密钥</span>
            <span class="kval mono">{{ e.apiKey ? (showKeyId === e.id ? e.apiKey : '•'.repeat(Math.min(16, e.apiKey.length))) : '（未填）' }}</span>
          </div>
          <div class="knote">
            <input v-model="editNote[e.id]" class="sh-input" placeholder="备注（可选）" @keyup.enter="saveNote(e)" />
            <button class="sh-btn" @click="saveNote(e)">存备注</button>
          </div>
          <div class="kops">
            <button class="sh-btn" @click="showKeyId = showKeyId === e.id ? '' : e.id">{{ showKeyId === e.id ? '隐藏' : '显示' }}</button>
            <button class="sh-btn" @click="copyText(e.apiKey, '密钥')">复制密钥</button>
            <button class="sh-btn" @click="copyText(e.baseUrl, '网关地址')">复制地址</button>
            <button class="sh-btn" @click="startEdit(e)">编辑</button>
            <button class="sh-btn danger" @click="delKey(e)">删除</button>
          </div>
        </li>
      </ul>
      <p v-else-if="!showAdd" class="sh-sub" style="margin-top: 8px">还没有保存任何第三方密钥。点右上「＋ 添加」把网关地址和 Key 存进来。</p>
    </section>

    <p class="aboutline">AI 聚合中心 v{{ APP_VERSION }} · 单机版 · 凭据只存本机，不上传任何服务器</p>
  </div>
</template>

<style scoped>
.hero {
  padding: 16px;
}
.hrow {
  display: flex;
  align-items: center;
  gap: 10px;
}
.logo {
  flex: none;
  width: 42px;
  height: 42px;
  border-radius: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 800;
  color: #fff;
  background: linear-gradient(135deg, #3f6dff, #7a5cff);
}
.hmain {
  flex: 1;
  min-width: 0;
}
.links {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 8px;
  margin-top: 12px;
}
.links .sh-btn {
  padding: 9px 4px;
  font-size: 12px;
}
.crow {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.sh-title.sm {
  font-size: 14px;
}
.kv {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.krow {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12.5px;
}
.krow > span:first-child {
  flex: 1;
  color: var(--text);
}
.ktime {
  width: 120px;
  padding: 7px 8px;
}
.dual {
  display: flex;
  gap: 8px;
}
.dual > * {
  flex: 1;
}
.mt {
  margin-top: 10px;
}
.crash {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px dashed var(--line);
}
.ctitle {
  font-size: 13px;
  font-weight: 600;
}
.crashbox {
  margin: 8px 0 0;
  padding: 10px;
  border-radius: 12px;
  background: var(--tile);
  border: 1px solid var(--line);
  font-size: 11px;
  line-height: 1.55;
  color: var(--warn-ink);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 160px;
  overflow-y: auto;
}
.linkrow {
  width: 100%;
  display: flex;
  justify-content: space-between;
  align-items: center;
  border: none;
  background: transparent;
  padding: 11px 2px;
  color: var(--text);
  font-size: 13.5px;
}
.linkrow + .linkrow {
  border-top: 1px solid var(--line);
}
.chev {
  color: var(--muted);
  font-size: 18px;
}
.apikeys {
  margin-bottom: 8px;
}
.donate-body {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.qr {
  width: 200px;
  height: 200px;
  object-fit: contain;
  margin: 0 auto;
  border-radius: 14px;
  background: #fff;
  padding: 8px;
}
.keyform {
  margin-top: 12px;
  padding: 10px;
  border-radius: 14px;
  background: var(--tile);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ta {
  resize: vertical;
}
.klist {
  list-style: none;
  margin: 12px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.kitem {
  padding: 11px;
  border-radius: 14px;
  background: var(--tile);
  border: 1px solid var(--line);
}
.ktop {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.kname {
  font-size: 13.5px;
  font-weight: 650;
  word-break: break-all;
}
.kline {
  display: flex;
  gap: 8px;
  margin-top: 6px;
  font-size: 12px;
}
.klabel {
  flex: none;
  color: var(--muted);
}
.kval {
  word-break: break-all;
  color: var(--text);
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.knote {
  display: flex;
  gap: 6px;
  margin-top: 8px;
}
.knote .sh-btn {
  flex: none;
  padding: 7px 10px;
  font-size: 12px;
}
.kops {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.kops .sh-btn {
  flex: 1 1 28%;
  padding: 7px 4px;
  font-size: 11.5px;
}
.aboutline {
  text-align: center;
  font-size: 11px;
  color: var(--muted);
  margin: 12px 0 4px;
}
</style>
