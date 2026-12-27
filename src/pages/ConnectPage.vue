<script setup lang="ts">
/**
 * 连接页：填 Remote API 地址 + Bearer 密钥，测通即可进入。
 * 配置由 client.ts 统一持久化（Preferences），重启自动恢复。
 */
import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ApiError, enterOfflineMode, getHubConfig, normalizeBaseUrl, ping, setHubConfig } from '@/api/client'

const route = useRoute()
const router = useRouter()

const baseUrl = ref('')
const apiKey = ref('')
const showKey = ref(false)
const busy = ref(false)
const errorMsg = ref('')
const okMsg = ref('')

onMounted(() => {
  const cfg = getHubConfig()
  baseUrl.value = cfg.baseUrl
  apiKey.value = cfg.apiKey
})

function describe(e: unknown): string {
  if (e instanceof ApiError) return e.message
  return e instanceof Error ? e.message : String(e)
}

async function skip() {
  // 允许「先不连」：进 App 只能看界面，账号数据全在 Hub 上，本地没有可填的东西。
  await enterOfflineMode()
  const from = typeof route.query.from === 'string' ? route.query.from : '/overview'
  void router.replace(from)
}

async function connect() {
  errorMsg.value = ''
  okMsg.value = ''
  const base = normalizeBaseUrl(baseUrl.value)
  if (!base) {
    errorMsg.value = '先填 Hub 地址，例如 http://192.168.1.10:8327'
    return
  }
  busy.value = true
  try {
    // 先写内存配置，ping 才打得到目标；ping 失败则回滚
    await setHubConfig({ baseUrl: base, apiKey: apiKey.value })
    const r = await ping()
    baseUrl.value = base
    okMsg.value = `连接正常（${r.latencyMs} ms）`
    const from = typeof route.query.from === 'string' ? route.query.from : '/overview'
    setTimeout(() => void router.replace(from), 350)
  } catch (e) {
    errorMsg.value = describe(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="page">
    <div class="hero">
      <h1>Jet Hub</h1>
      <p class="sub">连接你自己的 Hub 电脑，管理全部渠道账号池</p>
    </div>

    <p v-if="errorMsg" class="alert err">{{ errorMsg }}</p>
    <p v-if="okMsg" class="alert ok">{{ okMsg }}</p>

    <div class="card">
      <div class="field">
        <label>Hub 地址</label>
        <input
          v-model="baseUrl"
          placeholder="http://192.168.1.10:8327"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          inputmode="url"
        />
        <p class="hint">Remote API 独立端口，默认 8327。手机要和 Hub 在同一局域网。</p>
      </div>

      <div class="field">
        <label>密钥（Bearer）</label>
        <div class="row">
          <input
            v-model="apiKey"
            :type="showKey ? 'text' : 'password'"
            placeholder="DSH_OPENAI_GATEWAY_API_KEY"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
          />
          <button class="mini" @click="showKey = !showKey">{{ showKey ? '隐藏' : '显示' }}</button>
        </div>
        <p class="hint">
          与 OpenAI 网关共用同一把：Hub 电脑上的
          <span class="mono">$DSH_HOME/openai-gateway/api-key</span>
        </p>
      </div>

      <button class="primary" :disabled="busy" @click="connect">
        {{ busy ? '连接中…' : '测试并连接' }}
      </button>

      <button class="skip" @click="skip">先跳过，进去看看</button>
      <p class="hint center">
        跳过也能用：粘凭据类的渠道（魔搭 / 七牛 / 百智 / OpenCode / MonkeyCode / Today / 豆包…）
        可以先存进手机保险箱，连上 Hub 后一键推送。签到、授权页、真实用量仍然要连上 Hub 才有。
        地址之后随时可以在「设置 → Hub 连接」补。
      </p>
    </div>

    <p class="foot">
      密钥只存在本机 Preferences，不会上传到任何第三方服务器。<br />
      制作人 冬夜子时 · 打赏码在「设置 → 关于」里
    </p>
  </div>
</template>

<style scoped>
.page {
  padding: 0 18px calc(28px + env(safe-area-inset-bottom));
  color: var(--text);
}
.hero {
  padding: 56px 0 22px;
}
.hero h1 {
  margin: 0;
  font-size: 26px;
  letter-spacing: 0.5px;
}
.sub {
  margin: 8px 0 0;
  font-size: 13px;
  color: var(--muted);
}
.alert {
  margin: 0 0 12px;
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 13px;
  line-height: 1.5;
}
.alert.err {
  background: rgba(229, 72, 77, 0.12);
  border: 1px solid rgba(229, 72, 77, 0.4);
  color: var(--danger-ink);
}
.alert.ok {
  background: rgba(56, 193, 114, 0.12);
  border: 1px solid rgba(56, 193, 114, 0.4);
  color: var(--ok-ink);
}
.card {
  padding: 16px;
  border-radius: 16px;
  border: 1px solid var(--line);
  background: var(--card);
}
.field {
  margin-bottom: 16px;
}
.field label {
  display: block;
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 7px;
}
.field input {
  width: 100%;
  padding: 12px;
  border-radius: 11px;
  border: 1px solid var(--line);
  background: var(--bg);
  font-size: 14px;
}
.row {
  display: flex;
  gap: 8px;
  align-items: center;
}
.row input {
  flex: 1;
  min-width: 0;
}
.mini {
  flex: none;
  padding: 11px 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: transparent;
  font-size: 12px;
  color: var(--text);
}
.hint {
  margin: 7px 0 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--muted);
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
}
.primary {
  width: 100%;
  padding: 14px;
  border: none;
  border-radius: 13px;
  background: var(--accent);
  color: #fff;
  font-size: 15px;
  font-weight: 600;
}
.skip {
  width: 100%;
  margin-top: 10px;
  padding: 11px;
  border: none;
  border-radius: 12px;
  background: transparent;
  color: var(--muted);
  font-size: 13px;
  text-decoration: underline;
  text-underline-offset: 3px;
}
.hint.center {
  margin-top: 8px;
  text-align: center;
  line-height: 1.6;
}
.primary:disabled {
  opacity: 0.6;
}
.foot {
  margin: 16px 4px 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--muted);
}
</style>
