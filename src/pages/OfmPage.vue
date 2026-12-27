<script setup lang="ts">
/**
 * OFM 面板：把 Our Free Model 客户端整块搬进手机（精简但功能齐）。
 * 概览（用量/状态）· 模型（目录/筛选/探活/复制）· 渠道（内置免费/自建服务/第三方路由）· 接入（本机 OpenAI 地址+Key、网关设置）。
 */
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { Preferences } from '@capacitor/preferences'
import {
  autoPickModel,
  capsOf,
  contextLabel,
  currentOfmConfig,
  explainOfmError,
  isOfmReady,
  loadOfmConfig,
  saveOfmConfig,
  streamOfm,
  syncOfmChannel,
  type OfmMode,
  type OfmModel,
} from '../api/ofm'
import { explainFreeError } from '../api/ofm/free-lane'
import { loadCatalog, probeModel } from '../api/ofm/catalog'
import { loadPanel, markProbe, panel, savePanel } from '../api/ofm/panel'
import { resetUsage, usageTotals, type UsageTotals } from '../api/ofm/usage'
import { apiKeyEntries, loadApiKeys, type ApiKeyEntry } from '../api/apikeys'
import { applyChannels, gatewayStatus, loadChannels, regenerateKey, type GatewayStatus } from '../api/gateway'
import { httpText } from '../api/ofm/native-http'
import {
  EAC_REPO,
  loadEac,
  openEacRepo,
  saveEac,
  verifyStar,
  type EacState,
} from '../api/ofm/eac'

const router = useRouter()

const PICK_KEY = 'aicenter.ofm.pick'

type Tab = 'overview' | 'models' | 'channels' | 'access'
const tab = ref<Tab>('overview')

const mode = ref<OfmMode>('builtin')
const baseUrl = ref('')
const apiKey = ref('')
const models = ref<OfmModel[]>([])
const loading = ref(false)
const err = ref('')
const info = ref('')
const picked = ref('')
const testingModel = ref('')
const probingAll = ref(false)
const status = ref<GatewayStatus | null>(null)
const usage = ref<UsageTotals | null>(null)
const copiedTip = ref('')

/* ---------------- EAC 协作渠道（GitHub 点星解锁） ---------------- */
const eac = ref<EacState | null>(null)
const eacLogin = ref('')
const eacBusy = ref('')
const eacMsg = ref('')
/** 需授权档（OpenCode 付费模型，不是 EAC 那批；填 Console Key 才能用）。 */
const consoleCount = computed(() => models.value.filter((m) => !m.x_ofm_free && m.x_ofm_needs_auth).length)

async function initEac(): Promise<void> {
  eac.value = await loadEac()
  if (eac.value?.login) eacLogin.value = eac.value.login
}

async function gotoStar(): Promise<void> {
  eacMsg.value = ''
  try {
    await openEacRepo()
    eacMsg.value = '已打开仓库页：登录 GitHub → 点右上角 Star → 回来点「校验授权」'
  } catch (e) {
    eacMsg.value = `打开浏览器失败：${e instanceof Error ? e.message : String(e)}`
  }
}

async function checkStar(): Promise<void> {
  const login = eacLogin.value.trim()
  if (!login) {
    eacMsg.value = '先填你的 GitHub 用户名'
    return
  }
  eacBusy.value = 'check'
  eacMsg.value = ''
  try {
    const r = await verifyStar(login)
    if (r.checked && r.starred) {
      await saveEac({
        login,
        starred: true,
        checkedAt: Date.now(),
        manual: false,
        key: eac.value?.key,
        keyNote: eac.value?.keyNote,
      })
      eac.value = (await loadEac()) ?? null
      eacMsg.value = r.message
      return
    }
    eacMsg.value = r.message
  } catch (e) {
    eacMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    eacBusy.value = ''
  }
}

/** 核对不上（没网/页面改版）时的手动担保，标 manual 以免和真校验混淆。 */
async function manualConfirm(): Promise<void> {
  const login = eacLogin.value.trim()
  if (!login) {
    eacMsg.value = '先填你的 GitHub 用户名'
    return
  }
  await saveEac({
    login,
    starred: true,
    checkedAt: Date.now(),
    manual: true,
    key: eac.value?.key,
    keyNote: eac.value?.keyNote,
  })
  eac.value = (await loadEac()) ?? null
  eacMsg.value = '已按「手动确认」记录：本机认为你点过 Star（未联网核对）'
}

async function revokeEac(): Promise<void> {
  await saveEac(null)
  eac.value = null
  eacMsg.value = '已清除本机授权记录'
}

const serviceState = reactive<Record<string, { ok: boolean; at: number; message: string }>>({})
const routeState = reactive<Record<string, string>>({})

const kw = ref('')
const kindFilter = ref<'all' | 'free' | 'kilo' | 'auth'>('all')
const capFilter = ref<'all' | 'vision' | 'reasoning' | 'tools'>('all')
const stateFilter = ref<'all' | 'alive' | 'untested' | 'dead'>('all')

const freeCount = computed(() => models.value.filter((m) => m.x_ofm_free).length)
const kiloCount = computed(() => models.value.filter((m) => m.x_ofm_kilo).length)

async function toggleKilo(): Promise<void> {
  await savePanel({ kilo: !panel.value.kilo })
  await refreshCatalog(true)
}
const authCount = computed(() => models.value.length - freeCount.value)
const pickedModel = computed(() => models.value.find((m) => m.id === picked.value) ?? null)

const filtered = computed(() => {
  const q = kw.value.trim().toLowerCase()
  return models.value.filter((m) => {
    if (q && !m.id.toLowerCase().includes(q) && !(m.description ?? '').toLowerCase().includes(q)) return false
    if (kindFilter.value === 'free' && !m.x_ofm_free) return false
    if (kindFilter.value === 'kilo' && !m.x_ofm_kilo) return false
    if (kindFilter.value === 'auth' && m.x_ofm_free) return false
    if (capFilter.value === 'vision' && !capsOf(m).includes('vision')) return false
    if (capFilter.value === 'reasoning' && !capsOf(m).some((c) => /reason|think/.test(c))) return false
    if (capFilter.value === 'tools' && capsOf(m).includes('no-tools')) return false
    const probe = panel.value.probes[m.id]
    if (stateFilter.value === 'alive' && !probe?.ok) return false
    if (stateFilter.value === 'untested' && probe) return false
    if (stateFilter.value === 'dead' && (probe?.ok || !probe)) return false
    return true
  })
})

const aliveCount = computed(() => models.value.filter((m) => panel.value.probes[m.id]?.ok).length)

const weekMax = computed(() => {
  const days = usage.value?.days ?? []
  return Math.max(1, ...days.map((d) => d.requests))
})

function flash(message: string, bad = false) {
  if (bad) {
    err.value = message
    info.value = ''
  } else {
    info.value = message
    err.value = ''
  }
}

async function copyText(text: string, what: string) {
  if (!text) {
    flash(`没有${what}可复制`, true)
    return
  }
  try {
    await navigator.clipboard.writeText(text)
    copiedTip.value = what
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    document.body.removeChild(ta)
    copiedTip.value = what
  }
  window.setTimeout(() => (copiedTip.value = ''), 1800)
}

async function persistConfig(): Promise<void> {
  await saveOfmConfig({
    mode: mode.value,
    baseUrl: baseUrl.value.trim(),
    apiKey: apiKey.value.trim(),
    asChannel: currentOfmConfig().asChannel,
  })
}

async function refreshCatalog(silent = false): Promise<void> {
  loading.value = true
  if (!silent) {
    err.value = ''
    info.value = ''
  }
  try {
    await persistConfig()
    const result = await loadCatalog()
    models.value = result.models
    if (!result.models.some((m) => m.id === picked.value)) {
      const saved = (await Preferences.get({ key: PICK_KEY })).value
      const auto = autoPickModel(result.models.filter((m) => m.x_ofm_free))
      picked.value = saved && result.models.some((m) => m.id === saved) ? saved : auto?.id ?? ''
    }
    flash(`目录已刷新：${result.models.length} 个模型（免费可直聊 ${result.freeCount} 个）`)
  } catch (error) {
    models.value = []
    flash(explainOfmError(error), true)
  } finally {
    loading.value = false
  }
}

async function changeMode(next: OfmMode): Promise<void> {
  if (mode.value === next) return
  mode.value = next
  await savePanel({ builtin: next === 'builtin', service: next === 'service' })
  await refreshCatalog()
}

function choose(id: string): void {
  picked.value = id
  void Preferences.set({ key: PICK_KEY, value: id })
}

function chat(modelId?: string): void {
  const m = modelId || picked.value || autoPickModel(models.value.filter((x) => x.x_ofm_free))?.id || ''
  void router.push({ path: '/chat', query: { ofm: '1', model: m } })
}

async function probeOne(model: OfmModel): Promise<void> {
  if (testingModel.value) return
  if (!model.x_ofm_free) {
    flash(`${model.id} 需要登录/Key 才能调用，本机免费通道探活不了`, true)
    return
  }
  testingModel.value = model.id
  try {
    const result = await probeModel(model.id)
    await markProbe(model.id, result.ok, result.message)
    flash(`${model.id}：${result.ok ? '可用' : '不可用'} · ${result.message}`, !result.ok)
  } catch (error) {
    await markProbe(model.id, false, error instanceof Error ? error.message : String(error))
    flash(explainOfmError(error), true)
  } finally {
    testingModel.value = ''
  }
}

async function probeAllFree(): Promise<void> {
  if (probingAll.value) return
  probingAll.value = true
  const list = models.value.filter((m) => m.x_ofm_free)
  let ok = 0
  try {
    for (const model of list) {
      try {
        const result = await probeModel(model.id)
        await markProbe(model.id, result.ok, result.message)
        if (result.ok) ok += 1
      } catch (error) {
        await markProbe(model.id, false, error instanceof Error ? error.message : String(error))
      }
    }
    flash(`探活完成：${ok}/${list.length} 个免费模型可用`)
  } finally {
    probingAll.value = false
  }
}

async function testStream(): Promise<void> {
  const target = picked.value || models.value.find((m) => m.x_ofm_free)?.id
  if (!target) {
    flash('先刷新模型', true)
    return
  }
  const started = Date.now()
  let out = ''
  try {
    await streamOfm({
      model: target,
      messages: [{ role: 'user', content: '只回复两个字：可用' }],
      sessionKey: 'phone-panel-test',
      onDelta: (text) => (out += text),
    })
    flash(`对话测试通过（${target} · ${Date.now() - started} ms）：${out.trim().slice(0, 40) || '（无内容）'}`)
    await markProbe(target, true, `对话测试通过 ${Date.now() - started}ms`)
  } catch (error) {
    flash(explainOfmError(error), true)
  }
}

/* ----------------------------- 渠道 ----------------------------- */

async function testService(): Promise<void> {
  serviceState.service = { ok: false, at: Date.now(), message: '测试中…' }
  try {
    await persistConfig()
    const root = baseUrl.value.trim().replace(/\/+$/, '').replace(/\/v1$/, '')
    if (!root) throw new Error('先填 OFM 服务地址')
    const res = await httpText({
      url: `${root}/v1/models`,
      headers: apiKey.value.trim() ? { Authorization: `Bearer ${apiKey.value.trim()}` } : {},
      timeout: 15000,
    })
    const ok = res.status < 400
    serviceState.service = { ok, at: Date.now(), message: ok ? `HTTP ${res.status} · 可用` : explainFreeError(res.status, res.text) }
    flash(ok ? '自建 OFM 服务连上了' : '自建 OFM 服务返回错误', !ok)
  } catch (error) {
    serviceState.service = { ok: false, at: Date.now(), message: explainOfmError(error) }
    flash(explainOfmError(error), true)
  }
}

async function testRoute(entry: ApiKeyEntry): Promise<void> {
  routeState[entry.id] = '测试中…'
  try {
    const base = entry.baseUrl.replace(/\/+$/, '')
    if (!base) throw new Error('这条没有网关地址')
    const url = /\/v1$/.test(base) ? `${base}/models` : `${base}/v1/models`
    const res = await httpText({ url, headers: entry.apiKey ? { Authorization: `Bearer ${entry.apiKey}` } : {}, timeout: 15000 })
    routeState[entry.id] = res.status < 400 ? `可用 · HTTP ${res.status}` : `HTTP ${res.status}：${res.text.slice(0, 60)}`
  } catch (error) {
    routeState[entry.id] = error instanceof Error ? error.message : String(error)
  }
}

async function toggleRoute(entry: ApiKeyEntry): Promise<void> {
  const list = panel.value.routes.includes(entry.id)
    ? panel.value.routes.filter((id) => id !== entry.id)
    : [...panel.value.routes, entry.id]
  await savePanel({ routes: list })
}

async function syncGateway(): Promise<void> {
  if (mode.value !== 'service') {
    flash('内置免费通道的请求整形在 App 内完成，Java 网关不代办；要用 OpenAI 地址，走「接入」里的本机网关 + 第三方路由', true)
    return
  }
  const ok = await syncOfmChannel(models.value)
  flash(ok ? '已同步成本机网关的 ofm 渠道' : '同步失败：先确认本机网关已启动', !ok)
}

/* ----------------------------- 接入 / 设置 ----------------------------- */

async function refreshGateway(): Promise<void> {
  status.value = await gatewayStatus()
}

async function toggleLan(): Promise<void> {
  const next = !(status.value?.lan ?? false)
  const channels = await loadChannels()
  status.value = await applyChannels(channels, next)
  flash(next ? `局域网共享已开：${status.value.lanBaseUrl || '（拿不到本机地址，检查 WiFi）'}` : '局域网共享已关')
}

async function newKey(): Promise<void> {
  status.value = await regenerateKey()
  flash('已换新的本机 Key，记得去客户端更新')
}

async function refreshUsage(): Promise<void> {
  usage.value = await usageTotals()
}

async function resetSessions(): Promise<void> {
  await Preferences.remove({ key: 'aicenter.ofm.sessions' })
  flash('会话已重置（下一轮会重新分配）')
}

async function clearUsage(): Promise<void> {
  await resetUsage()
  await refreshUsage()
  flash('用量统计已清零')
}

onMounted(async () => {
  void initEac()
  await loadPanel()
  await loadApiKeys()
  try {
    const config = await loadOfmConfig()
    mode.value = config.mode
    baseUrl.value = config.baseUrl
    apiKey.value = config.apiKey
  } catch {
    /* 用默认值 */
  }
  await Promise.all([refreshCatalog(true), refreshGateway(), refreshUsage()])
  info.value = isOfmReady() ? '' : '还没配 OFM，先选一个模式'
})
</script>

<template>
  <div class="sh-page">
    <header class="sh-card hero">
      <div class="hrow">
        <div class="hmain">
          <h1 class="sh-title">OFM 模型池</h1>
          <p class="sh-sub">
            {{ mode === 'builtin' ? '内置免费通道 · 打开即用 · 不需要电脑地址' : '自建 OFM 服务 · 填地址和 Key' }}
          </p>
        </div>
        <span class="sh-pill" :class="models.length ? 'ok' : 'bad'">{{ models.length ? '已连接' : '未连接' }}</span>
      </div>

      <div class="statrow">
        <div class="stat"><b>{{ models.length }}</b><span>模型</span></div>
        <div class="stat"><b class="ok">{{ freeCount }}</b><span>免费可聊</span></div>
        <div class="stat"><b>{{ authCount }}</b><span>需授权</span></div>
        <div class="stat"><b>{{ aliveCount }}</b><span>已探活</span></div>
      </div>

      <div class="seg">
        <button class="seg-btn" :class="{ on: mode === 'builtin' }" @click="changeMode('builtin')">内置免费通道</button>
        <button class="seg-btn" :class="{ on: mode === 'service' }" @click="changeMode('service')">自建 OFM 服务</button>
      </div>

      <div class="acts">
        <button class="sh-btn primary" :disabled="loading" @click="refreshCatalog()">{{ loading ? '刷新中…' : '刷新目录' }}</button>
        <button class="sh-btn" :disabled="probingAll || !freeCount" @click="probeAllFree">{{ probingAll ? '探活中…' : '探活免费档' }}</button>
        <button class="sh-btn" :disabled="!models.length" @click="testStream">对话测试</button>
        <button class="sh-btn ok" @click="chat()">打开对话</button>
      </div>

      <p v-if="copiedTip" class="sh-note ok">已复制{{ copiedTip }}</p>
      <p v-if="info" class="sh-note ok">{{ info }}</p>
      <p v-if="err" class="sh-note bad">{{ err }}</p>
    </header>

    <div class="tabs">
      <button class="tab" :class="{ on: tab === 'overview' }" @click="tab = 'overview'">概览</button>
      <button class="tab" :class="{ on: tab === 'models' }" @click="tab = 'models'">模型</button>
      <button class="tab" :class="{ on: tab === 'channels' }" @click="tab = 'channels'">渠道</button>
      <button class="tab" :class="{ on: tab === 'access' }" @click="tab = 'access'">接入</button>
    </div>

    <!-- 概览 -->
    <template v-if="tab === 'overview'">
      <section class="sh-card">
        <h2 class="sh-title sm">用量统计（本机记录，不上传）</h2>
        <div class="ugrid">
          <div class="ubox"><b>{{ usage?.requests ?? 0 }}</b><span>累计请求</span></div>
          <div class="ubox"><b>{{ usage?.today.requests ?? 0 }}</b><span>今日请求</span></div>
          <div class="ubox"><b>{{ (usage?.prompt ?? 0).toLocaleString() }}</b><span>输入 token</span></div>
          <div class="ubox"><b>{{ (usage?.completion ?? 0).toLocaleString() }}</b><span>输出 token</span></div>
          <div class="ubox"><b :class="{ warn: (usage?.errors ?? 0) > 0 }">{{ usage?.errors ?? 0 }}</b><span>失败</span></div>
          <div class="ubox"><b>{{ panel.routes.length }}</b><span>启用路由</span></div>
        </div>
        <div class="week">
          <div v-for="d in usage?.days ?? []" :key="d.day" class="bar">
            <div class="bar-fill" :style="{ height: `${Math.max(4, (d.requests / weekMax) * 56)}px` }"></div>
            <span>{{ d.day.slice(5) }}</span>
          </div>
          <p v-if="!usage?.days?.length" class="sh-sub">还没有请求记录，去「打开对话」聊两句。</p>
        </div>
        <div class="dual mt">
          <button class="sh-btn" @click="refreshUsage">刷新统计</button>
          <button class="sh-btn danger" @click="clearUsage">清零</button>
        </div>
      </section>

      <section class="sh-card">
        <h2 class="sh-title sm">当前选中</h2>
        <template v-if="pickedModel">
          <div class="pick-name">{{ pickedModel.id }}</div>
          <p v-if="pickedModel.description" class="sh-sub">{{ pickedModel.description }}</p>
          <div class="tags">
            <span v-if="pickedModel.x_ofm_kilo" class="sh-pill ok">Kilo 免费</span>
            <span v-else-if="pickedModel.x_ofm_free" class="sh-pill ok">免费可聊</span>
            <span v-else class="sh-pill warn">需授权</span>
            <span v-if="contextLabel(pickedModel)" class="sh-pill">{{ contextLabel(pickedModel) }}</span>
            <span v-if="pickedModel.max_output" class="sh-pill">输出 ≤ {{ pickedModel.max_output }}</span>
            <span v-for="c in capsOf(pickedModel)" :key="c" class="sh-pill">{{ c }}</span>
          </div>
        </template>
        <p v-else class="sh-sub">还没有选模型，去「模型」里点一个，或点「刷新目录」自动挑。</p>
      </section>

      <section class="sh-card">
        <h2 class="sh-title sm">OFM 里有什么</h2>
        <ul class="feat">
          <li><b>模型目录</b>：上游全部模型 + 免费标记、上下文/输出、能力（视觉/思考/工具）</li>
          <li><b>探活</b>：对免费档真发一次请求，只有跑通才标「可用」</li>
          <li><b>渠道</b>：内置免费通道、Kilo 免费通道、自建 OFM 服务、第三方 Key 路由，各自开关</li>
          <li><b>接入</b>：本机 OpenAI 地址 + Key，局域网共享给电脑/平板</li>
          <li><b>用量</b>：请求数、token、失败数按天记，纯本机</li>
        </ul>
        <p class="sh-note">桌面版里的 EAC 协作走官方密封网关，纯手机端解不开；替代方案是「渠道」页的 Kilo 免费通道（匿名可用）与 OpenCode Console Key，不用登录官方账号（不伪造接口）。</p>
      </section>
    </template>

    <!-- 模型 -->
    <template v-else-if="tab === 'models'">
      <section class="sh-card">
        <input v-model="kw" class="sh-input" type="search" placeholder="搜索模型名称或 ID…" />
        <div class="filters">
          <button class="chip" :class="{ on: kindFilter === 'all' }" @click="kindFilter = 'all'">全部</button>
          <button class="chip" :class="{ on: kindFilter === 'free' }" @click="kindFilter = 'free'">免费可聊 {{ freeCount }}</button>
          <button class="chip" :class="{ on: kindFilter === 'kilo' }" @click="kindFilter = 'kilo'">Kilo {{ kiloCount }}</button>
          <button class="chip" :class="{ on: kindFilter === 'auth' }" @click="kindFilter = 'auth'">需授权 {{ authCount }}</button>
        </div>
        <div class="filters">
          <button class="chip" :class="{ on: capFilter === 'all' }" @click="capFilter = 'all'">全部能力</button>
          <button class="chip" :class="{ on: capFilter === 'vision' }" @click="capFilter = 'vision'">视觉</button>
          <button class="chip" :class="{ on: capFilter === 'reasoning' }" @click="capFilter = 'reasoning'">思考</button>
          <button class="chip" :class="{ on: capFilter === 'tools' }" @click="capFilter = 'tools'">工具</button>
        </div>
        <div class="filters">
          <button class="chip" :class="{ on: stateFilter === 'all' }" @click="stateFilter = 'all'">全部状态</button>
          <button class="chip" :class="{ on: stateFilter === 'alive' }" @click="stateFilter = 'alive'">已探活</button>
          <button class="chip" :class="{ on: stateFilter === 'untested' }" @click="stateFilter = 'untested'">未探活</button>
          <button class="chip" :class="{ on: stateFilter === 'dead' }" @click="stateFilter = 'dead'">探活失败</button>
        </div>
        <p class="sh-sub">共 {{ filtered.length }} 个 · 点卡片选中</p>
      </section>

      <ul class="mlist">
        <li v-for="m in filtered" :key="m.id">
          <div class="sh-card mitem" :class="{ on: picked === m.id }" @click="choose(m.id)">
            <div class="mtop">
              <span class="mname">{{ m.id }}</span>
              <span v-if="panel.probes[m.id]?.ok" class="sh-pill ok">可用</span>
              <span v-else-if="panel.probes[m.id]" class="sh-pill bad">失败</span>
              <span v-else class="sh-pill">未探活</span>
            </div>
            <p v-if="m.description" class="mdesc">{{ m.description }}</p>
            <div class="tags">
              <span v-if="m.x_ofm_kilo" class="sh-pill ok">Kilo 免费</span>
              <span v-else-if="m.x_ofm_free" class="sh-pill ok">免费</span>
              <span v-else class="sh-pill warn">需授权</span>
              <span v-if="contextLabel(m)" class="sh-pill">{{ contextLabel(m) }}</span>
              <span v-if="m.max_output" class="sh-pill">输出 {{ m.max_output }}</span>
              <span v-for="c in capsOf(m)" :key="c" class="sh-pill">{{ c }}</span>
            </div>
            <div class="mops">
              <button class="sh-btn" :disabled="testingModel === m.id" @click.stop="probeOne(m)">
                {{ testingModel === m.id ? '探活中…' : '探活' }}
              </button>
              <button class="sh-btn" @click.stop="copyText(m.id, '模型 ID')">复制 ID</button>
              <button class="sh-btn ok" :disabled="!m.x_ofm_free" @click.stop="chat(m.id)">对话</button>
            </div>
            <p v-if="panel.probes[m.id]?.message" class="probe-msg">{{ panel.probes[m.id]?.message }}</p>
          </div>
        </li>
      </ul>
      <p v-if="!filtered.length" class="sh-sub" style="text-align: center; padding: 20px 0">没有匹配的模型</p>
    </template>

    <!-- 渠道 -->
    <template v-else-if="tab === 'channels'">
      <section class="sh-card">
        <div class="crow">
          <div>
            <h2 class="sh-title sm">内置免费通道</h2>
            <p class="sh-sub">匿名访问上游免费模型，不需要任何账号；本机原生请求，不受浏览器跨域限制</p>
          </div>
          <button class="sh-switch" :class="{ on: panel.builtin }" @click="savePanel({ builtin: !panel.builtin })"></button>
        </div>
        <div class="kvline"><span>免费模型</span><b>{{ freeCount }} 个</b></div>
        <div class="kvline"><span>当前状态</span><b :class="{ ok: models.length }">{{ models.length ? '已连接' : '未连接' }}</b></div>
        <div class="dual mt">
          <button class="sh-btn primary" :disabled="loading" @click="refreshCatalog()">刷新目录</button>
          <button class="sh-btn" :disabled="probingAll || !freeCount" @click="probeAllFree">全部探活</button>
        </div>
      </section>

      <section class="sh-card">
        <div class="crow">
          <div>
            <h2 class="sh-title sm">Kilo 免费通道</h2>
            <p class="sh-sub">匿名免登录，16 个免费模型（EAC 的替代）；官方提示上游可能记录提示词，别发敏感内容</p>
          </div>
          <button class="sh-switch" :class="{ on: panel.kilo }" @click="toggleKilo"></button>
        </div>
        <div class="kvline"><span>Kilo 免费模型</span><b>{{ kiloCount }} 个</b></div>
        <div class="kvline">
          <span>当前状态</span>
          <b :class="{ ok: panel.kilo && kiloCount > 0 }">{{ panel.kilo ? (kiloCount ? '已接入' : '未连接（点刷新目录）') : '已关闭' }}</b>
        </div>
        <p class="sh-sub">走原生请求、无跨域问题；模型名带 <span class="mono">:free</span> 后缀，直接点「对话」即可。</p>
      </section>

      <section class="sh-card eac">
        <div class="crow">
          <div>
            <h2 class="sh-title sm">EAC 协作渠道</h2>
            <p class="sh-sub">官方规则：GitHub 登录并给 {{ EAC_REPO }} 点 Star 即解锁；取消 Star 后失效</p>
          </div>
          <span class="sh-pill" :class="eac?.starred ? 'ok' : ''">
            {{ eac?.starred ? '已授权' : '未授权' }}
          </span>
        </div>

        <div v-if="eac?.starred" class="kvline">
          <span>授权账号</span>
          <b>@{{ eac.login }}{{ eac.manual ? '（手动确认）' : '' }}</b>
        </div>
        <div v-if="eac?.starred" class="kvline">
          <span>核对时间</span>
          <b>{{ eac.checkedAt ? new Date(eac.checkedAt).toLocaleString() : '—' }}</b>
        </div>

        <div class="dual mt">
          <button class="sh-btn primary" @click="gotoStar">去 GitHub 点 Star</button>
          <button class="sh-btn" :disabled="eacBusy === 'check'" @click="checkStar">
            {{ eacBusy === 'check' ? '核对中…' : '校验授权' }}
          </button>
        </div>
        <input v-model="eacLogin" class="sh-input mt" placeholder="你的 GitHub 用户名（校验用，如 octocat）" autocapitalize="off" spellcheck="false" />
        <div class="dual mt">
          <button class="sh-btn" @click="manualConfirm">我已 Star（手动确认）</button>
          <button v-if="eac" class="sh-btn danger" @click="revokeEac">清除授权</button>
        </div>
        <p v-if="eacMsg" class="sh-note" :class="eac?.starred ? 'ok' : ''">{{ eacMsg }}</p>

        <div v-if="eac?.starred" class="eac-body">
          <div class="kvline"><span>EAC 14 个模型</span><b>本机暂不可直连</b></div>
          <p class="sh-sub">
            点 Star 只是拿到资格。EAC 模型走官方密封网关（凭据 AES 密封 + 请求 HMAC 签名 + 桌面宿主门禁），
            纯手机端解不开这层门禁，所以这里不伪造接口。
          </p>
          <p class="sh-sub">
            替代：① 上面的 <b>Kilo 免费通道</b>（匿名免登录，nemotron / flint 等和 EAC 高度重合）；
            ② <b>OpenCode Console 付费 Key</b>（解锁「需授权」那 {{ consoleCount }} 个模型）；
            ③ 电脑端 OFM 开「API 接入」转发，手机把 OFM 地址填成电脑的。
          </p>
        </div>
      </section>

      <section class="sh-card">
        <div class="crow">
          <div>
            <h2 class="sh-title sm">自建 OFM 服务</h2>
            <p class="sh-sub">有电脑/服务器在跑 OFM 服务时填这里；可同步成本机网关的 ofm 渠道</p>
          </div>
          <button class="sh-switch" :class="{ on: mode === 'service' }" @click="changeMode(mode === 'service' ? 'builtin' : 'service')"></button>
        </div>
        <input v-model="baseUrl" class="sh-input" placeholder="http://192.168.x.x:18900（可带 /v1）" />
        <input v-model="apiKey" class="sh-input" type="password" placeholder="管理 Key（没有就留空）" />
        <div class="dual mt">
          <button class="sh-btn" @click="testService">连接测试</button>
          <button class="sh-btn" @click="syncGateway">同步为网关渠道</button>
        </div>
        <p v-if="serviceState.service" class="sh-note" :class="serviceState.service.ok ? 'ok' : 'bad'">{{ serviceState.service.message }}</p>
      </section>

      <section class="sh-card">
        <div class="crow">
          <div>
            <h2 class="sh-title sm">第三方 Key 路由</h2>
            <p class="sh-sub">来自「我的 → 第三方 API 密钥管理」；在这里启用后会参与路由</p>
          </div>
          <button class="sh-btn" @click="router.push('/settings')">去管理</button>
        </div>
        <ul v-if="apiKeyEntries.length" class="routes">
          <li v-for="entry in apiKeyEntries" :key="entry.id" class="route">
            <div class="rrow">
              <span class="rname">{{ entry.name }}</span>
              <button class="sh-switch sm" :class="{ on: panel.routes.includes(entry.id) }" @click="toggleRoute(entry)"></button>
            </div>
            <p class="rurl">{{ entry.baseUrl || '（没填地址）' }}</p>
            <div class="dual">
              <button class="sh-btn" @click="testRoute(entry)">测试连通</button>
              <button class="sh-btn" @click="copyText(entry.apiKey, '密钥')">复制密钥</button>
            </div>
            <p v-if="routeState[entry.id]" class="sh-sub">{{ routeState[entry.id] }}</p>
          </li>
        </ul>
        <p v-else class="sh-sub">还没有第三方密钥。</p>
      </section>
    </template>

    <!-- 接入 -->
    <template v-else>
      <section class="sh-card">
        <div class="crow">
          <div>
            <h2 class="sh-title sm">本机 OpenAI 接入</h2>
            <p class="sh-sub">同一个 WiFi 里的电脑/平板/别的 App 都能填这个地址</p>
          </div>
          <span class="sh-pill" :class="status?.running ? 'ok' : 'bad'">{{ status?.running ? '运行中' : '未启动' }}</span>
        </div>
        <div class="kvline"><span>本机地址</span><b class="mono">{{ status?.baseUrl ?? '—' }}</b></div>
        <button class="sh-btn block" @click="copyText(status?.baseUrl ?? '', '本机地址')">复制本机地址</button>
        <div class="kvline"><span>局域网地址</span><b class="mono">{{ status?.lanBaseUrl || '（未开局域网）' }}</b></div>
        <button class="sh-btn block" @click="copyText(status?.lanBaseUrl ?? '', '局域网地址')">复制局域网地址</button>
        <div class="kvline"><span>Key</span><b class="mono">{{ status?.localKey ? status.localKey.slice(0, 14) + '…' : '—' }}</b></div>
        <button class="sh-btn block" @click="copyText(status?.localKey ?? '', '本机 Key')">复制 Key</button>
        <div class="dual mt">
          <button class="sh-btn" :class="{ ok: status?.lan }" @click="toggleLan">{{ status?.lan ? '关闭局域网共享' : '开启局域网共享' }}</button>
          <button class="sh-btn danger" @click="newKey">换新 Key</button>
        </div>
        <p class="sh-note">外部客户端里填：Base URL 上面那个 + Key 上面那个，模型名用「渠道id/模型名」。手机和电脑要在同一个 WiFi，且路由器别开 AP 隔离。</p>
      </section>

      <section class="sh-card">
        <h2 class="sh-title sm">服务设置</h2>
        <div class="kvline"><span>已处理请求</span><b>{{ status?.requests ?? 0 }}</b></div>
        <div class="kvline"><span>失败</span><b :class="{ warn: (status?.failures ?? 0) > 0 }">{{ status?.failures ?? 0 }}</b></div>
        <p v-if="status?.lastError" class="sh-note bad">{{ status.lastError }}</p>
        <div class="dual mt">
          <button class="sh-btn" @click="refreshGateway">刷新状态</button>
          <button class="sh-btn" @click="router.push('/gateway')">渠道与端口</button>
        </div>
        <button class="sh-btn block mt" @click="resetSessions">重置免费通道会话</button>
      </section>

      <section class="sh-card">
        <h2 class="sh-title sm">关于这套面板</h2>
        <p class="sh-sub">
          内置免费通道 = 把 Our Free Model 的免费线路（请求整形 + 官方工具面 + 会话标识）搬进 App，直连上游，不需要电脑。
          自建服务 = 原来的 OFM 服务地址；第三方 Key = 你自己的中转，都在「渠道」里开关。
        </p>
      </section>
    </template>
  </div>
</template>

<style scoped>
.hero {
  padding: 16px;
}
.hrow {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
}
.hmain {
  min-width: 0;
}
.statrow {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 8px;
  margin-top: 12px;
}
.stat {
  background: var(--tile);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 8px 4px;
  text-align: center;
}
.stat b {
  display: block;
  font-size: 16px;
}
.stat b.ok {
  color: var(--ok-ink);
}
.stat span {
  font-size: 10.5px;
  color: var(--muted);
}
.seg {
  display: flex;
  gap: 6px;
  margin-top: 12px;
}
.seg-btn {
  flex: 1;
  padding: 9px 6px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--muted);
  font-size: 12px;
}
.seg-btn.on {
  color: var(--accent-ink);
  border-color: var(--accent);
  background: rgba(79, 125, 255, 0.15);
  font-weight: 600;
}
.acts {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 8px;
  margin-top: 10px;
}
.tabs {
  display: flex;
  gap: 4px;
  padding: 4px;
  margin-bottom: 10px;
  border-radius: 14px;
  background: var(--tile);
  border: 1px solid var(--line);
}
.tab {
  flex: 1;
  padding: 8px 4px;
  border: none;
  border-radius: 11px;
  background: transparent;
  color: var(--muted);
  font-size: 12.5px;
}
.tab.on {
  background: rgba(79, 125, 255, 0.18);
  color: var(--accent-ink);
  font-weight: 650;
}
.sh-title.sm {
  font-size: 14px;
}
.ugrid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
  margin-top: 10px;
}
.ubox {
  background: var(--tile);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 9px 6px;
  text-align: center;
}
.ubox b {
  display: block;
  font-size: 15px;
}
.ubox b.warn {
  color: var(--warn-ink);
}
.ubox span {
  font-size: 10.5px;
  color: var(--muted);
}
.week {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  margin-top: 12px;
  min-height: 80px;
}
.bar {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}
.bar-fill {
  width: 70%;
  border-radius: 6px 6px 2px 2px;
  background: linear-gradient(180deg, #6a8dff, #3f6dff);
}
.bar span {
  font-size: 9.5px;
  color: var(--muted);
}
.pick-name {
  font-size: 15px;
  font-weight: 700;
  word-break: break-all;
  margin-top: 6px;
}
.tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 8px;
}
.feat {
  margin: 8px 0 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.9;
  color: var(--text);
}
.feat b {
  color: var(--accent-ink);
}
.filters {
  display: flex;
  gap: 6px;
  overflow-x: auto;
  margin-top: 8px;
  padding-bottom: 2px;
  scrollbar-width: none;
}
.filters::-webkit-scrollbar {
  display: none;
}
.chip {
  flex: none;
  padding: 6px 11px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--muted);
  font-size: 11.5px;
  white-space: nowrap;
}
.chip.on {
  color: var(--accent-ink);
  border-color: var(--accent);
  background: rgba(79, 125, 255, 0.16);
}
.mlist {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.mitem {
  margin: 0;
  padding: 12px;
  cursor: pointer;
}
.mitem.on {
  border-color: var(--ok);
  box-shadow: 0 0 0 1px rgba(61, 220, 151, 0.35);
}
.mtop {
  display: flex;
  align-items: center;
  gap: 8px;
}
.mname {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 650;
  word-break: break-all;
}
.mdesc {
  margin: 5px 0 0;
  font-size: 11.5px;
  color: var(--muted);
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.mops {
  display: flex;
  gap: 6px;
  margin-top: 9px;
}
.mops > * {
  flex: 1;
  padding: 7px 4px;
  font-size: 11.5px;
}
.probe-msg {
  margin: 7px 0 0;
  font-size: 10.5px;
  color: var(--muted);
  word-break: break-all;
}
.crow {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
}
.kvline {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  margin-top: 8px;
  font-size: 12px;
  color: var(--muted);
}
.kvline b {
  color: var(--text);
  word-break: break-all;
  text-align: right;
}
.kvline b.ok {
  color: var(--ok-ink);
}
.kvline b.warn {
  color: var(--warn-ink);
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.routes {
  list-style: none;
  margin: 10px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.route {
  padding: 10px;
  border-radius: 13px;
  background: var(--tile);
  border: 1px solid var(--line);
}
.rrow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.rname {
  font-size: 13px;
  font-weight: 600;
}
.rurl {
  margin: 4px 0 8px;
  font-size: 11px;
  color: var(--muted);
  word-break: break-all;
}
.sh-switch.sm {
  width: 38px;
  height: 22px;
}
.sh-switch.sm::after {
  width: 16px;
  height: 16px;
}
.sh-switch.sm.on::after {
  transform: translateX(16px);
}
/* EAC 卡 */
.eac {
  border-color: rgba(125, 176, 255, 0.35);
}
.eac-body {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}
.eac-list {
  margin: 10px 0 0;
  padding: 0;
  list-style: none;
}
.eac-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px dashed var(--line);
  font-size: 12px;
}
</style>
