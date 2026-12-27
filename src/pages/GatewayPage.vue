<script setup lang="ts">
/**
 * 本机网关（P3）：把手机变成一个 OpenAI 兼容端点。
 *
 * 这一页做四件事：
 * 1. 管渠道（地址 / Key / 模型），预置 ModelScope 免费推理与 OFM 两条，其余自己加；
 * 2. 起停服务、切局域网（手机 IP 给别的设备连）；
 * 3. 展示 Base URL + 本机 Key，一键复制；
 * 4. 生成「一键导入」配置（JSON / 纯文本），Cline、Cherry Studio、OpenAI SDK 直接用。
 */
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { Clipboard } from '@capacitor/clipboard'
import {
  applyChannels,
  buildImport,
  gatewayStatus,
  loadChannels,
  orderChannels,
  regenerateKey,
  saveChannels,
  startGateway,
  stopGateway,
  type Channel,
  type GatewayStatus,
} from '@/api/gateway'
import { loadVault } from '@/api/vault'
import {
  RELAY_DEFAULTS,
  configureRelay,
  probeRelay,
  relayStatus,
  startRelay,
  stopRelay,
  type RelayStatus,
} from '@/api/relay'

const router = useRouter()

const status = ref<GatewayStatus | null>(null)
const channels = ref<Channel[]>([])
const busy = ref(false)
const errorMsg = ref('')
const infoMsg = ref('')
const showKey = ref(false)

const relay = ref<RelayStatus | null>(null)
const relayBusy = ref(false)
const relayOpen = ref(false)
const relayBase = ref(RELAY_DEFAULTS.baseUrl)
const relayToken = ref(RELAY_DEFAULTS.relayToken)
const relayKey = ref(RELAY_DEFAULTS.publicKey)

const relayOn = computed(() => !!relay.value?.running)
const relayOnline = computed(() => !!relay.value?.online)

async function loadRelay() {
  try {
    relay.value = await relayStatus()
    if (relay.value.baseUrl) relayBase.value = relay.value.baseUrl
    if (relay.value.relayToken) relayToken.value = relay.value.relayToken
    if (relay.value.publicKey) relayKey.value = relay.value.publicKey
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  }
}

async function saveRelay(enabled: boolean) {
  relayBusy.value = true
  try {
    relay.value = await configureRelay({
      baseUrl: relayBase.value.trim(),
      relayToken: relayToken.value.trim(),
      publicKey: relayKey.value.trim(),
      enabled,
    })
    flash(enabled ? '公网共享已开：手机开始领任务' : '公网共享已关')
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    relayBusy.value = false
  }
}

async function toggleRelay() {
  relayBusy.value = true
  try {
    relay.value = relayOn.value ? await stopRelay() : await startRelay()
    flash(relayOn.value ? '公网共享已开' : '公网共享已关')
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    relayBusy.value = false
  }
}

async function testRelay() {
  relayBusy.value = true
  try {
    relay.value = await probeRelay()
    flash(relay.value.httpStatus === 200 ? '中转在线' : `中转返回 ${relay.value.httpStatus}`)
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    relayBusy.value = false
  }
}

const running = computed(() => !!status.value?.running)
const activeCount = computed(() => channels.value.filter((c) => c.enabled && c.baseUrl).length)
const bundle = computed(() =>
  status.value ? buildImport(status.value, channels.value) : null,
)

function flash(message: string) {
  infoMsg.value = message
  window.setTimeout(() => {
    if (infoMsg.value === message) infoMsg.value = ''
  }, 2600)
}

async function refresh() {
  try {
    channels.value = await loadChannels()
    status.value = await gatewayStatus()
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  }
}

async function sync(restart = true) {
  busy.value = true
  errorMsg.value = ''
  try {
    await saveChannels(channels.value)
    status.value = await applyChannels(channels.value, status.value?.lan)
    if (!restart) await stopGateway()
    status.value = await gatewayStatus()
    flash(running.value ? `已生效：${status.value.baseUrl}` : '已保存，服务已停止')
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function toggleRun() {
  busy.value = true
  errorMsg.value = ''
  try {
    status.value = running.value ? await stopGateway() : await startGateway()
    flash(running.value ? '本机服务已启动' : '本机服务已停止')
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function toggleLan() {
  const next = !status.value?.lan
  busy.value = true
  try {
    status.value = await applyChannels(channels.value, next)
    flash(next ? '已开局域网：同一 WiFi 的设备能连' : '已关局域网：只有本机能连')
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function newKey() {
  busy.value = true
  try {
    status.value = await regenerateKey()
    flash('已换新 Key，旧 Key 立刻失效')
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

function addChannel() {
  channels.value = orderChannels([
    ...channels.value,
    {
      id: `ch${channels.value.length + 1}`,
      name: '新渠道',
      baseUrl: '',
      apiKey: '',
      models: [],
      enabled: false,
      category: '',
    },
  ])
}

function removeChannel(index: number) {
  channels.value.splice(index, 1)
}

/** 保险箱里的 API Key 直接带进渠道，省得再抄一遍。 */
async function importFromVault() {
  busy.value = true
  try {
    const items = await loadVault()
    const apiKeys = items.filter((i) => i.kind === 'apiKey' && i.secret)
    if (apiKeys.length === 0) {
      flash('保险箱里没有 API Key 类凭据（先去添加账号那存一个）')
      return
    }
    let filled = 0
    for (const item of apiKeys) {
      const target = channels.value.find((c) => c.id === item.provider)
      if (target && !target.apiKey) {
        target.apiKey = item.secret
        filled += 1
      }
    }
    if (filled === 0) {
      flash('找到 Key 了，但对应渠道已经在用；可手动复制或新建渠道')
      return
    }
    await saveChannels(channels.value)
    flash(`从保险箱带进 ${filled} 个 Key，点「保存并重启」生效`)
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function copy(text: string, label: string) {
  try {
    await Clipboard.write({ string: text })
    flash(`${label}已复制`)
  } catch {
    errorMsg.value = '复制失败，长按文本手动选吧'
  }
}

function modelsText(c: Channel): string {
  return c.models.join(', ')
}

function setModels(c: Channel, value: string) {
  c.models = value
    .split(/[,，\s\n]+/)
    .map((m) => m.trim())
    .filter(Boolean)
}

onMounted(async () => {
  await refresh()
  await loadRelay()
})
</script>

<template>
  <div class="page">
    <header class="head">
      <button class="icon" @click="router.back()">‹</button>
      <div class="head-main">
        <h1>本机网关</h1>
        <p class="sub">手机就是一个 OpenAI 接口 · 不需要电脑</p>
      </div>
      <span class="dot" :class="{ on: running }"></span>
    </header>

    <!-- 状态 -->
    <section class="card">
      <div class="row between">
        <div>
          <p class="label">服务状态</p>
          <p class="value">{{ running ? '运行中' : '已停止' }}</p>
        </div>
        <button class="pill" :class="{ ok: running }" :disabled="busy" @click="toggleRun">
          {{ running ? '停止' : '启动' }}
        </button>
      </div>
      <div class="kv">
        <span>Base URL</span>
        <code>{{ status?.baseUrl ?? '—' }}</code>
      </div>
      <div class="kv">
        <span>API Key</span>
        <code class="key">{{ showKey ? status?.localKey : '••••••••••••' }}</code>
      </div>
      <div class="row gap">
        <button class="mini" @click="showKey = !showKey">{{ showKey ? '隐藏' : '显示' }}</button>
        <button
          class="mini"
          :disabled="!status"
          @click="copy(`${status?.baseUrl}\n${status?.localKey}`, '地址和 Key')"
        >
          复制地址+Key
        </button>
        <button class="mini" :disabled="busy" @click="newKey">换 Key</button>
      </div>
      <div class="row between lan">
        <div>
          <p class="label">局域网模式</p>
          <p class="hint">
            {{ status?.lan ? `同 WiFi 可连：${status?.lanBaseUrl || '拿不到本机 IP'}` : '只允许本机 App 连 127.0.0.1' }}
          </p>
        </div>
        <button class="pill" :class="{ ok: status?.lan }" :disabled="busy" @click="toggleLan">
          {{ status?.lan ? '关闭' : '开启' }}
        </button>
      </div>
      <p class="hint">
        已服务 {{ status?.requests ?? 0 }} 次请求<span v-if="status?.failures">，失败 {{ status.failures }} 次</span>
        <span v-if="status?.lastError"> · 最近错误：{{ status.lastError.slice(0, 80) }}</span>
      </p>
    </section>

    <!-- 公网共享 -->
    <section class="card">
      <div class="row between">
        <div>
          <p class="label">公网共享（Cloudflare Tunnel）</p>
          <p class="hint">
            {{
              relayOn
                ? relayOnline
                  ? `已接入中转 · 已服务 ${relay?.served ?? 0} 次`
                  : `已开启，正在连中转…${relay?.lastError ? '（' + relay.lastError.slice(0, 60) + '）' : ''}`
                : '关着：只有本机 / 同 WiFi 能连'
            }}
          </p>
        </div>
        <button class="pill" :class="{ ok: relayOn }" :disabled="relayBusy" @click="toggleRelay">
          {{ relayOn ? '关闭' : '开启' }}
        </button>
      </div>

      <div class="kv">
        <span>公网 Base URL</span>
        <code>{{ relay?.publicBaseUrl || relayBase + '/v1' }}</code>
      </div>
      <div class="kv">
        <span>公网 Key</span>
        <code class="key">{{ relayKey }}</code>
      </div>
      <div class="row gap">
        <button class="mini" @click="copy(`${relay?.publicBaseUrl || relayBase + '/v1'}\n${relayKey}`, '公网地址和 Key')">
          复制公网地址+Key
        </button>
        <button class="mini" :disabled="relayBusy" @click="testRelay">测试中转</button>
      </div>
      <p class="hint">
        手机不开任何入站端口，凭据只在本机；中转只转发字节。电脑/朋友那边填上面两样就能用，
        模型名照样是「渠道id/模型名」。
      </p>

      <button class="mini wide" @click="relayOpen = !relayOpen">
        {{ relayOpen ? '收起通道设置' : '通道设置（中转地址 / 令牌）' }}
      </button>
      <div v-if="relayOpen" class="relay-form">
        <input v-model="relayBase" class="sh-input" placeholder="中转地址，例如 https://relay.example.com" />
        <input v-model="relayToken" class="sh-input" placeholder="通道令牌 relayToken" />
        <input v-model="relayKey" class="sh-input" placeholder="公网 Key（给别人用的那串）" />
        <button class="mini" :disabled="relayBusy" @click="saveRelay(relayOn)">保存</button>
      </div>
    </section>

    <!-- 一键导入 -->
    <section class="card">
      <h2>给别的客户端接入</h2>
      <p class="hint">Cline / Roo / Cherry Studio / ChatBox / OpenAI SDK：选 OpenAI Compatible，填这三样。</p>
      <div class="kv">
        <span>Base URL</span>
        <code>{{ bundle?.baseUrl }}</code>
      </div>
      <div class="kv">
        <span>模型名</span>
        <code>{{ bundle?.models.length ? bundle.models.slice(0, 3).join('、') + (bundle.models.length > 3 ? '…' : '') : '（还没启用渠道）' }}</code>
      </div>
      <div class="row gap">
        <button class="mini" @click="copy(bundle?.text ?? '', '接入说明')">复制说明</button>
        <button class="mini" @click="copy(bundle?.json ?? '', '配置 JSON')">复制 JSON</button>
      </div>
    </section>

    <!-- 渠道 -->
    <section class="card">
      <div class="row between">
        <h2>渠道（{{ activeCount }}/{{ channels.length }} 已启用）</h2>
        <button class="mini" @click="addChannel">＋ 添加</button>
      </div>
      <p class="hint">
        只收 OpenAI 兼容地址（以 /v1 结尾）。模型名对外变成「渠道id/模型名」，几十家重名也不会串。
        OFM 这类要自己填地址的固定在列表最下面。
      </p>

      <div v-for="(c, i) in channels" :key="i" class="channel">
        <div class="row between">
          <input v-model="c.name" class="title-input" placeholder="渠道名" />
          <label class="switch">
            <input v-model="c.enabled" type="checkbox" />
            <span>{{ c.enabled ? '启用' : '停用' }}</span>
          </label>
        </div>
        <p v-if="c.id === 'ofm'" class="hint small ofm-note">
          这条由「OFM 模型池」页自动填：去那里填一次地址，模型和 Key 会同步过来，不用在这手填。
        </p>
        <label class="field">
          <span>渠道 id（对外前缀）</span>
          <input v-model="c.id" placeholder="modelscope" autocapitalize="off" spellcheck="false" />
        </label>
        <label class="field">
          <span>Base URL</span>
          <input v-model="c.baseUrl" placeholder="https://api.example.com/v1" autocapitalize="off" spellcheck="false" />
        </label>
        <label class="field">
          <span>API Key</span>
          <input v-model="c.apiKey" type="password" placeholder="sk-..." autocapitalize="off" spellcheck="false" />
        </label>
        <label class="field">
          <span>模型名（逗号分隔）</span>
          <textarea
            :value="modelsText(c)"
            rows="2"
            placeholder="Qwen/Qwen3-235B-A22B-Instruct-2507, deepseek-ai/DeepSeek-V3.1"
            @input="setModels(c, ($event.target as HTMLTextAreaElement).value)"
          ></textarea>
        </label>
        <button class="mini danger" @click="removeChannel(i)">删除这个渠道</button>
      </div>

      <div class="row gap" style="margin-top: 10px">
        <button class="primary" :disabled="busy" @click="sync()">保存并重启</button>
        <button class="mini" :disabled="busy" @click="importFromVault">从保险箱带 Key</button>
      </div>
    </section>

    <p v-if="infoMsg" class="ok">{{ infoMsg }}</p>
    <p v-if="errorMsg" class="err">{{ errorMsg }}</p>

    <p class="foot">
      Key 只存在本机（应用私有目录），不上传任何服务器。用不到的时候点「停止」，别让它一直占端口。
    </p>
  </div>
</template>

<style scoped>
.page {
  padding: 0 14px calc(20px + env(safe-area-inset-bottom));
  color: var(--text);
}
.head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 0 12px;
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
.dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--track-off);
}
.dot.on {
  background: var(--ok-ink);
  box-shadow: 0 0 8px rgba(110, 231, 165, 0.6);
}
.card {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 12px 13px;
  margin-bottom: 12px;
}
h2 {
  font-size: 13.5px;
  margin: 0 0 6px;
}
.row {
  display: flex;
  align-items: center;
  margin-bottom: 8px;
}
.row.between {
  justify-content: space-between;
}
.row.gap {
  gap: 8px;
  flex-wrap: wrap;
}
.row.lan {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
  align-items: flex-start;
}
.label {
  margin: 0;
  font-size: 11px;
  color: var(--muted);
}
.value {
  margin: 2px 0 0;
  font-size: 15px;
  font-weight: 600;
}
.kv {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-bottom: 8px;
}
.kv span {
  font-size: 11px;
  color: var(--muted);
}
code {
  display: block;
  font-size: 12px;
  background: var(--tile-soft);
  border-radius: 8px;
  padding: 7px 9px;
  word-break: break-all;
  color: var(--accent-ink);
}
code.key {
  letter-spacing: 0.3px;
}
.hint {
  margin: 4px 0 0;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--muted);
}
.pill {
  background: var(--card);
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 6px 14px;
  font-size: 12px;
}
.pill.ok {
  background: rgba(110, 231, 165, 0.14);
  border-color: rgba(110, 231, 165, 0.45);
  color: var(--ok-ink);
}
.mini {
  background: var(--card);
  color: var(--accent-ink);
  border: 1px solid var(--line);
  border-radius: 9px;
  padding: 7px 11px;
  font-size: 12px;
}
.mini.danger {
  color: var(--danger-ink);
  margin-top: 4px;
}
.primary {
  background: var(--accent);
  color: #fff;
  border: none;
  border-radius: 10px;
  padding: 9px 16px;
  font-size: 13px;
  font-weight: 600;
}
.primary:disabled,
.mini:disabled {
  opacity: 0.45;
}
.ofm-note {
  border-left: 2px solid var(--accent);
  padding-left: 8px;
  margin: 8px 0 0;
}
.channel {
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 10px;
  margin-top: 10px;
  background: var(--tile-soft);
}
.title-input {
  flex: 1;
  background: transparent;
  border: none;
  color: var(--text);
  font-size: 13.5px;
  font-weight: 600;
  padding: 2px 0;
}
.switch {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--muted);
}
.field {
  display: block;
  margin-top: 8px;
}
.field span {
  display: block;
  font-size: 10.5px;
  color: var(--muted);
  margin-bottom: 4px;
}
.field input,
.field textarea {
  width: 100%;
  box-sizing: border-box;
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: 9px;
  padding: 8px 9px;
  font-size: 12.5px;
  resize: vertical;
}
.ok {
  font-size: 12px;
  color: var(--ok-ink);
  margin: 6px 0;
}
.err {
  font-size: 12px;
  color: var(--danger-ink);
  margin: 6px 0;
}
.foot {
  font-size: 11px;
  line-height: 1.6;
  color: var(--muted);
  margin-top: 10px;
}
.relay-form {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin-top: 8px;
}
.relay-form .sh-input {
  font-size: 12.5px;
  padding: 8px 10px;
}
.mini.wide {
  width: 100%;
  margin-top: 8px;
}
</style>
