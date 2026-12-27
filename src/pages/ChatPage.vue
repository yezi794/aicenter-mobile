<script setup lang="ts">
/**
 * 免费模型对话（P2 合流）：走**本机网关**，不直连上游。
 *
 * 为什么绕自己一圈：WebView 直连各家 API 会被 CORS 挡（对方不放 CORS 头），
 * 而本机网关是我们自己的进程、全开 CORS，所以对话、模型列表都从这里进，
 * 顺带还能验证网关真的可用 —— 外部客户端拿到的是同一套地址和 Key。
 */
import { computed, nextTick, onMounted, onUnmounted, reactive, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Preferences } from '@capacitor/preferences'
import { ApiError } from '@/api/client'
import {
  applyChannels,
  gatewayStatus,
  loadChannels,
  type Channel,
  type GatewayStatus,
} from '@/api/gateway'
import { creditsOf, recordUsage } from '@/api/usage-ledger'
import { setBackInterceptor } from '@/back'
import { newId } from '@/api/ac/finance'
import {
  autoPickModel,
  explainOfmError,
  loadOfmConfig,
  probeOfm,
  streamOfm,
  type OfmModel,
} from '@/api/ofm'

const router = useRouter()
const route = useRoute()

interface Msg {
  role: 'user' | 'assistant'
  content: string
  reasoning?: string
}

const CHAT_KEY = 'aicenter.chat.v1'

const status = ref<GatewayStatus | null>(null)
const channels = ref<Channel[]>([])
const models = ref<string[]>([])
const model = ref('')
const messages = ref<Msg[]>([])
const input = ref('')
const sending = ref(false)
const errorMsg = ref('')
const usage = ref('')
const showReasoning = ref<Record<number, boolean>>({})
/** 模型来源：ofm = App 内置/自建的 OFM 免费通道；gateway = 本机 OpenAI 网关。 */
const source = ref<'ofm' | 'gateway'>('ofm')
const ofmModels = ref<OfmModel[]>([])
const listEl = ref<HTMLElement | null>(null)
let controller: AbortController | null = null

const ready = computed(() => !!status.value?.running)
const hasModels = computed(() => models.value.length > 0)

function currentModel(): string {
  return model.value || models.value[0] || ''
}

async function refresh() {
  errorMsg.value = ''
  try {
    await loadOfmConfig()
    try {
      ofmModels.value = await probeOfm()
    } catch (e) {
      ofmModels.value = []
      errorMsg.value = explainOfmError(e)
    }
    if (source.value === 'ofm') {
      models.value = ofmModels.value.map((m) => m.id)
      if (!models.value.includes(model.value)) model.value = autoPickModel(ofmModels.value)?.id ?? models.value[0] ?? ''
      return
    }
    channels.value = await loadChannels()
    status.value = await gatewayStatus()
    if (!status.value.running) status.value = await applyChannels(channels.value, status.value.lan)
    await loadModels()
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  }
}

async function switchSource(next: 'ofm' | 'gateway') {
  if (source.value === next) return
  source.value = next
  model.value = ''
  await refresh()
}

/** 模型列表取自网关自己的 /v1/models（就是「渠道id/模型名」）。 */
async function loadModels() {
  models.value = []
  const s = status.value
  if (!s?.running) return
  try {
    const r = await fetch(`${s.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${s.localKey}` },
    })
    if (!r.ok) return
    const payload = (await r.json()) as { data?: { id?: string }[] }
    models.value = (payload.data ?? []).map((m) => String(m?.id ?? '')).filter(Boolean)
  } catch {
    /* 网关没起来就没模型可选，界面会给提示 */
  }
}

/** 用户是否正贴底看最新内容；向上翻历史时自动暂停跟随，不再被拽回底部。 */
let followBottom = true
let scrollFrame = 0

function onListScroll(): void {
  const el = listEl.value
  if (!el) return
  followBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
}

async function scrollToEnd(force = false): Promise<void> {
  if (force) followBottom = true
  if (!force && !followBottom) return
  await nextTick()
  cancelAnimationFrame(scrollFrame)
  scrollFrame = requestAnimationFrame(() => {
    const el = listEl.value
    if (el && (force || followBottom)) el.scrollTop = el.scrollHeight
  })
}

async function persist() {
  try {
    await Preferences.set({
      key: CHAT_KEY,
      value: JSON.stringify({ model: model.value, messages: messages.value.slice(-40) }),
    })
  } catch {
    /* 存不下就算了，不影响对话 */
  }
}

async function restore() {
  try {
    const { value } = await Preferences.get({ key: CHAT_KEY })
    if (!value) return
    const parsed = JSON.parse(value) as { model?: string; messages?: Msg[] }
    if (Array.isArray(parsed.messages)) messages.value = parsed.messages.slice(-40)
    if (parsed.model) model.value = parsed.model
  } catch {
    /* 坏数据当没有 */
  }
}

async function send() {
  const text = input.value.trim()
  if (!text || sending.value) return
  const s = status.value
  const useOfm = source.value === 'ofm'
  if (!useOfm && !s?.running) {
    errorMsg.value = '本机网关没起来，去「网关」页点一下启动，或切换到「OFM 免费通道」'
    return
  }
  const target = currentModel()
  if (!target) {
    errorMsg.value = useOfm ? '免费通道还没拉到模型，点右上「刷新」重试' : '还没有可用模型：先去「网关」页启用一个渠道并填模型名'
    return
  }

  errorMsg.value = ''
  usage.value = ''
  input.value = ''
  // 本次调用的观测盒：token / 积分 / 是否失败，收尾时一次性记进本机用量账本
  const seen = {
    prompt: 0,
    completion: 0,
    total: 0,
    credits: null as number | null,
    failed: false,
    sawUsage: false,
    requestId: newId(),
  }
  let requestStarted = false
  messages.value.push({ role: 'user', content: text })
  // 用 reactive 代理对象，流式 push 字符串时直接改代理才能触发 Vue 重渲染
  const reply = reactive<Msg>({ role: 'assistant', content: '', reasoning: '' })
  messages.value.push(reply)
  const index = messages.value.length - 1
  sending.value = true
  controller = new AbortController()
  followBottom = true
  await scrollToEnd(true)

  if (useOfm) {
    requestStarted = true
    try {
      await streamOfm({
        model: target,
        messages: messages.value
          .slice(0, -1)
          .filter((m) => m.content.trim() || m.role === 'user')
          .map((m) => ({ role: m.role, content: m.content })),
        sessionKey: 'phone-chat',
        signal: controller.signal,
        onDelta: (t) => {
          reply.content += t
          void scrollToEnd()
        },
        onReasoning: (t) => {
          reply.reasoning = (reply.reasoning ?? '') + t
          void scrollToEnd()
        },
        onUsage: (u) => {
          // 先把分字段并进累计状态，再算总数 —— 分段回传（先给 prompt=10，再给 completion=3）才不会算成 3
          if (u.prompt_tokens != null) seen.prompt = u.prompt_tokens
          if (u.completion_tokens != null) seen.completion = u.completion_tokens
          if (u.total_tokens != null) seen.total = u.total_tokens
          else seen.total = seen.prompt + seen.completion
          seen.sawUsage = true
          const c = creditsOf(u)
          if (c != null) seen.credits = c
          usage.value = `本次 ${seen.prompt} in / ${seen.completion} out / ${seen.total} total`
        },
      })
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') {
        seen.failed = true
        if (!reply.content) messages.value.splice(index, 1)
      } else {
        errorMsg.value = explainOfmError(e)
        seen.failed = true
        if (!reply.content && !reply.reasoning) messages.value.splice(index, 1)
      }
    } finally {
      sending.value = false
      controller = null
      if (requestStarted) {
        try {
          await recordUsage({
            requestId: seen.requestId,
            source: 'ofm',
            provider: 'ofm',
            account: 'OFM 免费通道',
            model: target,
            prompt: seen.prompt,
            completion: seen.completion,
            total: seen.total,
            credits: seen.credits,
            usageKnown: seen.sawUsage,
            failed: seen.failed,
          })
        } catch {
          errorMsg.value = (errorMsg.value ? errorMsg.value + '；' : '') + '对话已结束，但用量记录保存失败'
        }
      }
      await persist()
      await scrollToEnd()
    }
    return
  }

  requestStarted = true
  try {
    const body = {
      model: target,
      stream: true,
      messages: messages.value
        .slice(0, -1)
        .filter((m) => m.content.trim() || m.role === 'user')
        .map((m) => ({ role: m.role, content: m.content })),
    }
    const gw = s as GatewayStatus
    const res = await fetch(`${gw.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${gw.localKey}`,
        // 让原生别把这条再记一遍外部调用账本（App 内对话自己记，带账号/来源）
        'X-AICenter-Source': 'app-chat',
        // 同一个编号本机账本与网关流水各记一份，对账时才能合并去重
        ...(gw.supportsRequestId === true ? { 'X-AICenter-Request-Id': seen.requestId } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new ApiError(readError(detail) || `网关返回 ${res.status}`, 'upstream')
    }
    if (!res.body) throw new ApiError('网关没返回流', 'no-stream')

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const handle = (line: string) => {
      const t = line.trim()
      if (!t.startsWith('data:')) return
      const payload = t.slice(5).trim()
      if (!payload || payload === '[DONE]') return
      let chunk: {
        error?: { message?: string }
        choices?: { delta?: { content?: string | null; reasoning?: string | null; reasoning_content?: string | null } }[]
        usage?: { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number }
      }
      try {
        chunk = JSON.parse(payload)
      } catch {
        return
      }
      if (chunk.error?.message) throw new Error(chunk.error.message)
      const delta = chunk.choices?.[0]?.delta
      const reasoning = delta?.reasoning ?? delta?.reasoning_content
      if (reasoning) reply.reasoning = (reply.reasoning ?? '') + reasoning
      if (delta?.content) reply.content += delta.content
      if (chunk.usage) {
        if (chunk.usage.prompt_tokens != null) seen.prompt = chunk.usage.prompt_tokens
        if (chunk.usage.completion_tokens != null) seen.completion = chunk.usage.completion_tokens
        if (chunk.usage.total_tokens != null) seen.total = chunk.usage.total_tokens
        else seen.total = seen.prompt + seen.completion
        seen.sawUsage = true
        const c = creditsOf(chunk)
        if (c != null) seen.credits = c
        usage.value = `本次 ${seen.prompt} in / ${seen.completion} out / ${seen.total} total`
      }
      void scrollToEnd()
    }

    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) handle(line)
    }
    if (buffer) handle(buffer)
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') {
      // 用户中途点停：这次调用确实发生过，按「失败」记一笔，别白丢
      seen.failed = true
      if (!reply.content) messages.value.splice(index, 1)
    } else {
      const msg = e instanceof Error ? e.message : String(e)
      errorMsg.value = msg
      seen.failed = true
      if (!reply.content && !reply.reasoning) messages.value.splice(index, 1)
    }
  } finally {
    sending.value = false
    controller = null
    if (requestStarted) {
      const slash = target.indexOf('/')
      const provider = slash > 0 ? target.slice(0, slash) : 'gateway'
      try {
        await recordUsage({
          requestId: seen.requestId,
          // App 内对话就是 chat（原生网关凭 X-AICenter-Source: app-chat 已跳过记外部流水，不会重复）
          source: 'chat',
          provider,
          account: 'App 对话',
          model: slash > 0 ? target.slice(slash + 1) : target,
          prompt: seen.prompt,
          completion: seen.completion,
          total: seen.total,
          credits: seen.credits,
          usageKnown: seen.sawUsage,
          failed: seen.failed,
        })
      } catch {
        errorMsg.value = (errorMsg.value ? errorMsg.value + '；' : '') + '对话已结束，但用量记录保存失败'
      }
    }
    await persist()
    await scrollToEnd()
  }
}

function readError(body: string): string {
  if (!body) return ''
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string }
    const detail =
      typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? parsed.message
    return detail ?? ''
  } catch {
    return body.slice(0, 240)
  }
}

function stop() {
  controller?.abort()
}

async function clearChat() {
  messages.value = []
  usage.value = ''
  await Preferences.remove({ key: CHAT_KEY })
}

function toggleReasoning(i: number) {
  showReasoning.value[i] = !showReasoning.value[i]
}

onMounted(async () => {
  await restore()
  // 从 OFM 面板点进来时带 ?ofm=1&model=xxx；从网关点进来带 ?model=渠道id/模型名
  const wanted = typeof route.query.model === 'string' ? route.query.model : ''
  if (route.query.ofm === '1') source.value = 'ofm'
  else if (wanted && !ofmModels.value.some((m) => m.id === wanted) && /\.|\//.test(wanted)) source.value = 'gateway'
  await refresh()
  if (wanted && models.value.includes(wanted)) {
    model.value = wanted
    if (source.value === 'ofm') void Preferences.set({ key: 'aicenter.ofm.pick', value: wanted })
  } else if (wanted && models.value.length > 0 && !model.value) model.value = models.value[0]
  await scrollToEnd(true)
})

const unregisterBack = setBackInterceptor(() => {
  if (sending.value) {
    stop()
    return true
  }
  return false
})

onUnmounted(() => {
  unregisterBack()
  cancelAnimationFrame(scrollFrame)
  controller?.abort()
})
</script>

<template>
  <div class="page chat-page">
    <header class="head">
      <button class="icon" @click="router.back()">‹</button>
      <div class="head-main">
        <h1>免费模型对话</h1>
        <p class="sub">
          {{
            source === 'ofm'
              ? `走 OFM 免费通道 · ${models.length} 个模型`
              : ready
                ? `走本机网关 · ${models.length} 个模型`
                : '本机网关未启动'
          }}
        </p>
      </div>
      <button class="icon" title="清空" @click="clearChat">⌫</button>
    </header>

    <div class="src-seg">
      <button class="sbtn" :class="{ on: source === 'ofm' }" @click="switchSource('ofm')">OFM 免费通道</button>
      <button class="sbtn" :class="{ on: source === 'gateway' }" @click="switchSource('gateway')">本机网关</button>
    </div>

    <div class="picker">
      <select v-model="model" class="select">
        <option v-if="!hasModels" value="">没有可用模型</option>
        <option v-for="m in models" :key="m" :value="m">{{ m }}</option>
      </select>
      <button class="mini" @click="refresh">刷新</button>
    </div>

    <p v-if="!hasModels" class="empty">
      {{
        source === 'ofm'
          ? '免费通道还没拉到模型：点「刷新」重试，或到「OFM」页看看状态。'
          : '还没有可用模型。去「网关」页把一个渠道启用、填上 Key 和模型名，回来就能聊。'
      }}
    </p>

    <div ref="listEl" class="list" @scroll.passive="onListScroll">
      <div v-for="(m, i) in messages" :key="i" class="msg" :class="m.role">
        <div class="bubble">
          <button
            v-if="m.reasoning"
            class="reason-toggle"
            @click="toggleReasoning(i)"
          >
            {{ showReasoning[i] ? '收起思考' : '看思考过程' }}
          </button>
          <pre v-if="m.reasoning && showReasoning[i]" class="reason">{{ m.reasoning }}</pre>
          <p v-if="m.content" class="content">{{ m.content }}</p>
          <p v-else-if="sending && i === messages.length - 1" class="content dim">正在输出…</p>
        </div>
      </div>
    </div>

    <p v-if="usage" class="usage">{{ usage }}</p>
    <p v-if="errorMsg" class="err">{{ errorMsg }}</p>

    <div class="composer">
      <textarea
        v-model="input"
        rows="2"
        placeholder="问点什么…（Shift+Enter 换行）"
        @keydown.enter.exact.prevent="send"
      ></textarea>
      <button v-if="sending" class="send stop" @click="stop">停</button>
      <button v-else class="send" :disabled="!input.trim()" @click="send">发送</button>
    </div>
  </div>
</template>

<style scoped>
.src-seg {
  display: flex;
  gap: 6px;
  margin: 0 0 8px;
}
.sbtn {
  flex: 1;
  padding: 8px 4px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--muted);
  font-size: 12px;
}
.sbtn.on {
  color: var(--accent-ink);
  border-color: var(--accent);
  background: rgba(79, 125, 255, 0.15);
  font-weight: 600;
}
.page {
  display: flex;
  flex-direction: column;
  /* 外壳：底栏约 67px，页面本身不再整屏溢出（否则整页被顶得能滚一下、输入框还被底栏压） */
  height: calc(100dvh - 67px - env(safe-area-inset-bottom));
  padding: 0 14px calc(8px + env(safe-area-inset-bottom));
  color: var(--text);
}
.head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 0 6px;
}
.head-main {
  flex: 1;
}
h1 {
  font-size: 17px;
  margin: 0;
}
.sub {
  margin: 2px 0 0;
  font-size: 11.5px;
  color: var(--muted);
}
.icon {
  background: transparent;
  border: none;
  color: var(--text);
  font-size: 22px;
  padding: 2px 8px;
}
.picker {
  display: flex;
  gap: 8px;
  margin-bottom: 8px;
}
.select {
  flex: 1;
  background: var(--card);
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 9px 10px;
  font-size: 12.5px;
}
.mini {
  background: var(--card);
  color: var(--accent-ink);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 0 12px;
  font-size: 12px;
}
.empty {
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--muted);
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 12px;
}
.list {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 4px 0 8px;
}
.msg {
  display: flex;
}
.msg.user {
  justify-content: flex-end;
}
.bubble {
  max-width: 86%;
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 9px 12px;
}
.msg.user .bubble {
  background: rgba(64, 128, 255, 0.16);
  border-color: rgba(64, 128, 255, 0.4);
}
.content {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}
.content.dim {
  color: var(--muted);
}
.reason-toggle {
  background: transparent;
  border: none;
  color: var(--muted);
  font-size: 11px;
  padding: 0 0 6px;
}
.reason {
  margin: 0 0 8px;
  padding: 8px;
  background: var(--tile-soft);
  border-radius: 8px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--muted);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow-y: auto;
}
.usage {
  margin: 0 0 4px;
  font-size: 10.5px;
  color: var(--muted);
}
.err {
  margin: 0 0 6px;
  font-size: 12px;
  color: var(--danger-ink);
}
.composer {
  display: flex;
  gap: 8px;
  align-items: flex-end;
  padding-top: 6px;
  border-top: 1px solid var(--line);
}
textarea {
  flex: 1;
  resize: none;
  background: var(--card);
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 10px;
  font-size: 13.5px;
  line-height: 1.5;
}
.send {
  background: var(--accent);
  color: #fff;
  border: none;
  border-radius: 12px;
  padding: 11px 16px;
  font-size: 13.5px;
  font-weight: 600;
}
.send:disabled {
  opacity: 0.45;
}
.send.stop {
  background: var(--danger-ink);
  color: var(--stop-text, #14171c);
}
</style>
