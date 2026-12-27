<script setup lang="ts">
// AI-Center Loomy receipt v1
/**
 * 添加账号（单机版，全程不碰 Hub）：
 *  ① 选渠道 → ② 选登录方式 → ③ 存进本机账号池。
 *
 * 登录方式（按「能不能离线跑通」排序）：
 *   - 官方入口：用系统浏览器打开渠道自己的官网/控制台（默认，不碰本机数据）
 *   - 应用内登录：直达登录页，WebView 里登完自动抓 Cookie（扫码/短信/账号密码都在这里完成）
 *   - 自定义网址：没有预设的站点，粘一个登录页地址，同样自动抓
 *   - 粘贴凭据：Cookie / JSON / API Key，支持从剪贴板一键识别（cURL、Cookie 头、HAR 都能认）
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Clipboard } from '@capacitor/clipboard'
import { PROVIDERS, providerById, type ProviderKind } from '../api/providers'
import { captureConfig, captureFromUrl, captureLogin, captureSecret, inAppEntry } from '../api/login-capture'
import { addVaultItem, loadVault, vaultFor, type VaultKind } from '../api/vault'
import { hasBalanceProbe, isCheckinProvider } from '../api/checkin/adapters'
import BrandIcon from '../components/BrandIcon.vue'
import OfficialEntry from '../components/OfficialEntry.vue'
import { Browser } from '@capacitor/browser'

import LoomyReceipt from '../components/LoomyReceipt.vue'
const receipt = ref<{id:string;auto:boolean}|null>(null)
function returnToPool() {
  receipt.value = null
  void router.replace({path:'/accounts',query:{focus:'loomy'}})
}
const route = useRoute()
const router = useRouter()

const providerId = ref(String(route.query.provider ?? PROVIDERS[0]?.id ?? ''))
const selected = computed(() => providerById(providerId.value))
const capture = computed(() => captureConfig(providerId.value))
const entry = computed(() => inAppEntry(providerId.value))

type Method = 'inapp' | 'official' | 'custom' | 'paste'
function parseMethodParam(v: unknown): Method | null {
  return v === 'inapp' || v === 'official' || v === 'custom' || v === 'paste' ? v : null
}
function isKnownProvider(id: string): boolean {
  return PROVIDERS.some((p) => p.id === id)
}
/** 默认走应用内 WebView 登录；URL 带合法 method 参数时按参数预选。 */
const method = ref<Method>(parseMethodParam(route.query.method) ?? 'inapp')

/** 35 家都有预设抓取配置，都可以走应用内登录抓 Cookie。 */
const canInapp = computed(() => !!inAppEntry(providerId.value))

const busy = ref('')
/** 抓到的旧会话：必须先让用户确认，不能静默入池。 */
interface PendingReuse {
  secret: string
  domains: string[]
  verified: boolean
  provider: string
  via: 'preset' | 'custom'
  url: string
}

const pendingReuse = ref<PendingReuse | null>(null)
const lastDomains = ref<string[]>([])
const errorMsg = ref('')
const infoMsg = ref('')

const customUrl = ref('')
const pasteText = ref('')
const nickname = ref('')
const kind = ref<VaultKind>('cookie')

const KIND_LABEL: Record<ProviderKind, string> = { url: '浏览器授权', sms: '短信/扫码', paste: '粘贴凭据' }

const existing = computed(() => (providerId.value ? vaultFor(providerId.value) : []))
const accountCount = computed(() => existing.value.length)

function defaultKind(): VaultKind {
  if (isCheckinProvider(providerId.value)) return 'json'
  const paste = selected.value?.paste
  if (paste && paste.field === 'apiKey') return 'apiKey'
  return 'cookie'
}

function reset(): void {
  pendingReuse.value = null
  lastDomains.value = []
  customUrl.value = ''
  pasteText.value = ''
  nickname.value = ''
  kind.value = defaultKind()
  errorMsg.value = ''
  infoMsg.value = ''
}

watch(providerId, () => {
  receipt.value = null
  reset()
  method.value = parseMethodParam(route.query.method) ?? 'inapp'
  const qm = parseMethodParam(route.query.method)
  void router.replace({ path: '/accounts/add', query: { provider: providerId.value, ...(qm ? { method: qm } : {}) } })
  void loadVault()
})

// 同页路由 query 变化（如从外部链接切换 provider / method）：立即同步选中渠道和入口
watch(() => [route.query.provider, route.query.method], ([qp, qm]) => {
  const nextP = typeof qp === 'string' ? qp : ''
  const nextM = parseMethodParam(qm) ?? 'inapp'
  if (nextP && isKnownProvider(nextP) && nextP !== providerId.value) {
    providerId.value = nextP
    reset()
    method.value = nextM
    void loadVault()
  } else if (method.value !== nextM) {
    method.value = nextM
  }
})

watch([method, customUrl], () => {
  if (pendingReuse.value) pendingReuse.value = null
  lastDomains.value = []
})

async function openExternal(url: string): Promise<void> {
  if (!url) return
  try {
    await Browser.open({ url })
  } catch {
    window.open(url, '_blank')
  }
}

function domainLabel(list: string[]): string {
  if (!list.length) return '（未记录域名）'
  return list.length <= 4 ? list.join('、') : `${list.slice(0, 4).join('、')} 等 ${list.length} 个`
}

async function save(
  secret: string,
  extraKind?: VaultKind,
  opts?: { mode?: 'auto' | 'manual' | 'reused' | 'paste'; expectedProvider?: string },
): Promise<boolean> {
  const pid = opts?.expectedProvider ?? providerId.value
  if (!pid || pid !== providerId.value) {
    errorMsg.value = '待保存结果的渠道与当前所选渠道不一致，已阻止写入，请重新发起'
    return false
  }
  const modeTag = opts?.mode ?? 'manual'
  const note =
    method.value === 'inapp'
      ? modeTag === 'manual' ? '应用内登录（手动确认）' : '应用内登录自动抓取'
      : method.value === 'custom' ? `自定义网址：${customUrl.value}` : '手动粘贴'
  const n0 = vaultFor(pid).length
  const builtin = method.value === 'inapp'
  const savedAccount = await addVaultItem({
    provider: pid,
    nickname: nickname.value.trim(),
    kind: extraKind ?? kind.value,
    secret,
    note,
  })
  if (pid !== providerId.value) return true
  if (pid === 'loomy' && builtin && method.value === 'inapp' && savedAccount?.id) {
    receipt.value = {id:savedAccount.id,auto:modeTag==='auto'}
  }
  const mergedDup = vaultFor(pid).length === n0
  const baseInfo = mergedDup
    ? `相同凭据已在账号池里，已合并备注（不会重复建条目）`
    : `已加密存进本机账号池（${providerById(pid)?.name ?? pid}）`
  const verifyText =
    modeTag === 'auto'
      ? ' · 已识别网页登录特征'
      : modeTag === 'paste'
        ? ' · 手动粘贴凭据'
        : modeTag === 'reused'
          ? ' · 沿用旧会话（确认是这个账号再用来签到/对话）'
          : ' · 手动确认保存（未完全核验登录态，请核对账号）'
  const canCheckin = isCheckinProvider(pid)
  const canBalance = hasBalanceProbe(pid)
  const capText = canCheckin
    ? ' · 支持本机签到与查余额'
    : canBalance
      ? ' · 支持查询余额（暂不支持本机一键签到）'
      : ' · 暂不支持本机签到/查余额，可用于网关对话（取决于上游模型接口）'
  infoMsg.value = `${baseInfo}${verifyText} · 记录域名：${domainLabel(lastDomains.value)}${capText}`
  pasteText.value = ''
  nickname.value = ''
  return true
}

async function inAppLogin(clearBefore = false): Promise<void> {
  const targetProvider = providerId.value
  const targetMethod = method.value
  const targetEntryUrl = entry.value?.url || ''
  busy.value = 'inapp'
  errorMsg.value = ''
  infoMsg.value = ''
  pendingReuse.value = null
  try {
    const result = capture.value
      ? await captureLogin(targetProvider, clearBefore)
      : await captureFromUrl(targetEntryUrl, targetProvider, clearBefore)
    if (result.canceled) {
      infoMsg.value = '你取消了登录，随时可以再来'
      return
    }
    // 抓取期间用户切了渠道或登录方式：结果绝不落进新渠道，也不弹旧确认卡
    if (providerId.value !== targetProvider || method.value !== targetMethod) {
      infoMsg.value = '登录期间切换了渠道或方式，本次抓取结果已丢弃，请按当前选择重新发起'
      return
    }
    if (!result.ok) {
      errorMsg.value = '这次没读到 Cookie。常见原因：没真正登进去、登录页被拦、或者站点把登录态放在 localStorage 里（这种改用手动粘贴 Token）。'
      return
    }
    lastDomains.value = result.domains
    if (result.reused) {
      // 旧会话：不自动入池，交给用户拍板（确认卡绑定发起时的渠道与入口）
      pendingReuse.value = {
        secret: captureSecret(result),
        domains: result.domains,
        verified: result.verified,
        provider: targetProvider,
        via: 'preset',
        url: targetEntryUrl,
      }
      return
    }
    await save(captureSecret(result), 'cookie', {
      mode: result.manualConfirmed ? 'manual' : result.verified ? 'auto' : 'manual',
      expectedProvider: targetProvider,
    })
    if (!result.verified && !result.manualConfirmed) {
      infoMsg.value += '（预设 Cookie 名没对上，按登录后的页面特征判定；余额读不到就回来重抓）'
    }
  } catch (error) {
    errorMsg.value = error instanceof Error ? error.message : String(error)
  } finally {
    busy.value = ''
  }
}

async function useReused(): Promise<void> {
  const p = pendingReuse.value
  if (!p) return
  if (
    p.provider !== providerId.value ||
    (p.via === 'custom' && p.url !== customUrl.value.trim()) ||
    (p.via === 'preset' && method.value !== 'inapp')
  ) {
    pendingReuse.value = null
    errorMsg.value = '确认卡与当前渠道、入口方式或网址不一致，已作废，请重新发起登录'
    return
  }
  pendingReuse.value = null
  lastDomains.value = p.domains
  await save(p.secret, 'cookie', { mode: 'reused', expectedProvider: p.provider })
}

async function inAppLoginCustom(clearBefore = false, explicitUrl?: string): Promise<void> {
  const url = (explicitUrl ?? customUrl.value).trim()
  if (!/^https:\/\//i.test(url)) {
    errorMsg.value = '网址要以 https:// 开头（http:// 明文登录态容易被截获，不支持抓取）'
    return
  }
  const targetProvider = providerId.value
  busy.value = 'custom'
  errorMsg.value = ''
  pendingReuse.value = null
  try {
    const result = await captureFromUrl(url, targetProvider, clearBefore)
    if (result.canceled) {
      infoMsg.value = '已取消登录，未更改账号'
      return
    }
    if (providerId.value !== targetProvider || customUrl.value.trim() !== url) {
      infoMsg.value = '登录期间网址或渠道被修改，本次抓取结果已丢弃，请确认新地址后重新发起'
      return
    }
    if (!result.ok) {
      errorMsg.value = '没读到 Cookie 或令牌，确认登录成功了再点完成。'
      return
    }
    lastDomains.value = result.domains
    if (result.reused) {
      pendingReuse.value = {
        secret: captureSecret(result),
        domains: result.domains,
        verified: result.verified,
        provider: targetProvider,
        via: 'custom',
        url,
      }
      return
    }
    await save(captureSecret(result), 'cookie', {
      mode: result.manualConfirmed ? 'manual' : result.verified ? 'auto' : 'manual',
      expectedProvider: targetProvider,
    })
    if (!result.verified && !result.manualConfirmed) {
      infoMsg.value += '（未完全匹配登录态，请核对账号）'
    }
  } catch (error) {
    errorMsg.value = error instanceof Error ? error.message : String(error)
  } finally {
    busy.value = ''
  }
}

/** 待确认卡的「清掉重登」：严格按这张卡原来的入口方式与地址重发，绝不串到预设页。 */
async function retryPendingReuse(): Promise<void> {
  const p = pendingReuse.value
  if (!p) return
  if (p.provider !== providerId.value) {
    pendingReuse.value = null
    errorMsg.value = '当前渠道已切换，请在新渠道重新发起登录'
    return
  }
  pendingReuse.value = null
  if (p.via === 'custom') {
    if (customUrl.value.trim() && customUrl.value.trim() !== p.url) {
      errorMsg.value = '自定义网址已修改，请点击「开始登录」按新地址重新发起（本次未重登旧网址）'
      return
    }
    await inAppLoginCustom(true, p.url)
  } else {
    if (method.value !== 'inapp') method.value = 'inapp'
    await inAppLogin(true)
  }
}

/** 从剪贴板识别：cURL / Cookie 头 / JSON / 裸 token 都能认。 */
async function fillFromClipboard(): Promise<void> {
  try {
    const { value } = await Clipboard.read()
    const text = (value ?? '').trim()
    if (!text) {
      errorMsg.value = '剪贴板是空的'
      return
    }
    const parsed = parseCredential(text)
    pasteText.value = parsed.value
    if (parsed.kind) kind.value = parsed.kind
    infoMsg.value = `已从剪贴板识别为${parsed.label}（${parsed.value.length} 字符）`
  } catch (error) {
    errorMsg.value = `读剪贴板失败：${error instanceof Error ? error.message : String(error)}`
  }
}

/**
 * 智能识别凭据：
 *  - curl '…' -H 'cookie: a=b; c=d'   → 只留 cookie 值
 *  - 一长串 a=b; c=d                  → Cookie
 *  - {"token":"…"}                    → JSON
 *  - sk-… / ms-… / eyJ…               → API Key / Token
 */
function parseCredential(raw: string): { value: string; kind?: VaultKind; label: string } {
  const text = raw.trim()
  const cookieHeader = text.match(/cookie\s*:\s*([^\n'"]+)/i)
  if (cookieHeader?.[1]) return { value: cookieHeader[1].trim(), kind: 'cookie', label: 'Cookie 头' }
  if (/^\{[\s\S]*\}$/.test(text)) return { value: text, kind: 'json', label: 'JSON 凭据' }
  if (/^(sk-|ms-|oma_|mmoat_|drt-|dt-|eyJ)/.test(text)) return { value: text, kind: 'apiKey', label: 'Token/Key' }
  if (/^[^=;\s]+=[^=;\s]+(;\s*[^=;\s]+=[^=;\s]+)+/.test(text)) return { value: text, kind: 'cookie', label: 'Cookie' }
  return { value: text, label: '原文' }
}

async function savePaste(): Promise<void> {
  const text = pasteText.value.trim()
  if (!text) {
    errorMsg.value = '先把 Cookie / Key 粘进来（或者点「从剪贴板填入」）'
    return
  }
  busy.value = 'paste'
  errorMsg.value = ''
  try {
    const parsed = parseCredential(text)
    await save(parsed.value, parsed.kind ?? kind.value, { mode: 'paste' })
  } catch (error) {
    errorMsg.value = error instanceof Error ? error.message : String(error)
  } finally {
    busy.value = ''
  }
}

function back(): void {
  void router.back()
}

onMounted(async () => {
  reset()
  // 保留 URL 合法的入口预选，不再被 reset 重置回应用内
  method.value = parseMethodParam(route.query.method) ?? 'inapp'
  await loadVault()
})
</script>

<template>
  <div class="sh-page">
    <LoomyReceipt v-if="receipt" :key="receipt.id" :account-id="receipt.id" :auto="receipt.auto" @close="returnToPool" />
    <header class="head">
      <button class="sh-btn ghost back" @click="back">‹ 返回</button>
      <div class="htxt">
        <h1 class="sh-title">添加账号</h1>
        <p class="sh-sub">{{ selected?.name }} · 已有 {{ accountCount }} 个</p>
      </div>
    </header>

    <button class="sh-btn block" @click="router.push({path:'/account-plugins',query:{provider:providerId}})">查看本渠道账号插件</button>
    <section class="sh-card picker">
      <div class="chips">
        <button
          v-for="p in PROVIDERS"
          :key="p.id"
          class="chip"
          :class="{ on: p.id === providerId }"
          @click="providerId = p.id"
        >
          <BrandIcon :id="p.id" :name="p.name" :size="18" />
          <span>{{ p.name }}</span>
        </button>
      </div>
    </section>

    <section v-if="selected" class="sh-card">
      <div class="prow">
        <BrandIcon :id="selected.id" :name="selected.name" :size="44" />
        <div>
          <div class="pname">{{ selected.name }}</div>
          <p class="sh-sub">{{ KIND_LABEL[selected.kind] }}<span v-if="capture"> · 支持应用内直达登录并自动抓 Cookie</span></p>
        </div>
      </div>

      <div class="methods">
        <button v-if="canInapp" class="mbtn" :class="{ on: method === 'inapp' }" @click="method = 'inapp'">
          <b>应用内登录（推荐，自动抓 Cookie）</b>
          <span>直达登录页，登完 Cookie 自动存进本机 KeyStore（扫码、短信、密码都能走）</span>
        </button>
        <button class="mbtn" :class="{ on: method === 'custom' }" @click="method = 'custom'">
          <b>自定义网址</b>
          <span>指定某个登录页地址，同样登完自动抓 Cookie</span>
        </button>
        <button class="mbtn" :class="{ on: method === 'paste' }" @click="method = 'paste'">
          <b>粘贴凭据</b>
          <span>Cookie / JSON / API Key，支持剪贴板一键识别</span>
        </button>
        <button class="mbtn" :class="{ on: method === 'official' }" @click="method = 'official'">
          <b>官网 / API Key 控制台（系统浏览器）</b>
          <span>只是跳官网外链，不抓 Cookie；要给账号抓登录态请用上面的「应用内登录」</span>
        </button>
      </div>
    </section>

    <section v-if="selected && method === 'inapp' && canInapp" class="sh-card">
      <h2 class="sh-title sm">在应用内登录</h2>
      <p class="sh-sub">
        {{ capture ? '已经知道这家登录页在哪儿，直接进去登；登完自动把 Cookie 存进本机（KeyStore 加密），不用自己复制。' : '这家没有预设登录页，会打开官网，登完同样自动抓。' }}
      </p>
      <p class="sh-note">
        开页前如果发现这个站点已经登录过，会先弹窗问你要不要清掉 —— 不会把旧会话当成刚登的号。
      </p>
      <p v-if="selected.kind === 'sms'" class="sh-note">
        短信/扫码登录：登录页里选「验证码登录」发短信，或者用另一个设备扫页面上的码，完成后会自动回来存凭据。
      </p>
      <p v-if="selected.kind === 'paste'" class="sh-note">
        这类渠道网页端可能不发 Cookie（存在 localStorage）。如果自动抓不到，切「粘贴凭据」把 Token/Key 贴进来。
      </p>
      <button class="sh-btn primary block mt" :disabled="!!busy" @click="inAppLogin()">
        {{ busy === 'inapp' ? '登录页已打开…' : capture ? '打开登录页（登完自动抓 Cookie）' : '打开登录网址' }}
      </button>
      <div class="dual mt8" style="display: flex; gap: 8px">
        <button class="sh-btn" style="flex: 1" :disabled="!!busy" @click="inAppLogin(true)">换号：清旧 Cookie 重登</button>
        <button class="sh-btn" style="flex: 1" @click="openExternal(entry?.url || '')">系统浏览器打开</button>
      </div>
      <p class="sh-sub mt8">直达地址：{{ entry?.url || '（没有预设地址，请用「自定义网址」）' }}</p>
    </section>

    <section v-if="method === 'official' && selected" class="sh-card">
      <h2 class="sh-title sm">官网 / 控制台外链</h2>
      <OfficialEntry :key="`official-${selected.id}`" :provider="selected.id" />
      <button v-if="canInapp" class="sh-btn primary block mt" @click="method = 'inapp'">
        返回应用内登录（自动抓 Cookie）
      </button>
    </section>

    <section v-if="method === 'custom'" class="sh-card">
      <h2 class="sh-title sm">自定义登录网址</h2>
      <input v-model="customUrl" class="sh-input" placeholder="https://某站.com/login" autocapitalize="off" spellcheck="false" />
      <button class="sh-btn primary block mt" :disabled="!!busy" @click="inAppLoginCustom()">
        {{ busy === 'custom' ? '打开中…' : '打开并抓 Cookie' }}
      </button>
      <p class="sh-sub mt8">适合官网改版、或者你想顺手接一个没在列表里的站。</p>
    </section>

    <section v-if="method === 'paste'" class="sh-card">
      <h2 class="sh-title sm">粘贴凭据</h2>
      <div class="seg">
        <button
          v-for="k in (['cookie', 'json', 'apiKey'] as VaultKind[])"
          :key="k"
          class="seg-btn"
          :class="{ on: kind === k }"
          @click="kind = k"
        >
          {{ k === 'cookie' ? 'Cookie' : k === 'json' ? 'JSON 凭据' : 'API Key' }}
        </button>
      </div>
      <button class="sh-btn block mt" @click="fillFromClipboard">从剪贴板填入（自动识别 cURL / Cookie / Token）</button>
      <textarea v-model="pasteText" class="sh-input ta mt" rows="6" spellcheck="false" placeholder="把 Cookie、'cookie: a=b; c=d'、cURL 命令或 JSON 凭据粘进来"></textarea>
      <input v-model="nickname" class="sh-input mt" placeholder="备注名（可选，例如 主号 / 小号 2）" />
      <button class="sh-btn primary block mt" :disabled="!!busy" @click="savePaste">
        {{ busy === 'paste' ? '保存中…' : '加密保存到账号池' }}
      </button>
    </section>

    <section v-if="pendingReuse" class="sh-card warn">
      <h2 class="sh-title sm">检测到旧登录态，先确认一下</h2>
      <p class="sh-sub">
        进页面之前这个站点就已经登录过了，抓到的可能是<b>别的账号或过期会话</b>。将保存的域名：{{ domainLabel(pendingReuse.domains) }}。
      </p>
      <p class="sh-sub">
        {{ pendingReuse.verified ? '这条里看得出登录态的特征。' : '这条里没认出明显的登录态特征。' }}
      </p>
      <p class="sh-sub">
        来源：{{ providerById(pendingReuse.provider)?.name || pendingReuse.provider }} ·
        {{ pendingReuse.via === 'custom' ? '自定义网址 ' + pendingReuse.url : '预设登录入口' }}
      </p>
      <button class="sh-btn primary block mt" @click="useReused">是这个账号，保存它</button>
      <button class="sh-btn block mt" @click="retryPendingReuse">不是，清掉 Cookie 重新登录</button>
      <button class="sh-btn block mt" @click="pendingReuse = null">先不保存</button>
    </section>

    <p v-if="infoMsg" class="sh-note ok">{{ infoMsg }}</p>
    <p v-if="errorMsg" class="sh-note bad">{{ errorMsg }}</p>

    <section class="sh-card">
      <h2 class="sh-title sm">这家怎么登最省事</h2>
      <ul class="tips">
        <li><b>有官网登录页</b>：直接用「应用内登录」，扫码/短信/密码都行，登完自动存。</li>
        <li><b>只认 Cookie</b>：应用内登录一次即可，之后同一个站点的 Cookie 会复用；实在抓不到就用剪贴板。</li>
        <li><b>只认 Token/Key</b>：电脑上复制 cURL 整段，手机「从剪贴板填入」会自动挑出 cookie 或 token。</li>
        <li><b>需要签到</b>：把签到用的 JSON 凭据存成 JSON（这类渠道会自动默认 JSON）。</li>
      </ul>
      <button class="sh-btn block mt" @click="router.push('/accounts')">回到账号池</button>
    </section>
  </div>
</template>

<style scoped>
.head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 6px 2px 10px;
}
.back {
  padding: 7px 11px;
  font-size: 12px;
}
.htxt {
  min-width: 0;
}
.picker {
  padding: 10px;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-height: 168px;
  overflow-y: auto;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 10px 6px 6px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--text);
  font-size: 11.5px;
}
.chip.on {
  border-color: var(--accent);
  background: rgba(79, 125, 255, 0.16);
  color: var(--accent-ink);
}
.prow {
  display: flex;
  align-items: center;
  gap: 10px;
}
.pname {
  font-size: 15px;
  font-weight: 700;
}
.methods {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 12px;
}
.mbtn {
  text-align: left;
  padding: 11px 12px;
  border-radius: 13px;
  border: 1px solid var(--line);
  background: var(--tile);
  color: var(--text);
}
.mbtn b {
  display: block;
  font-size: 13px;
}
.mbtn span {
  display: block;
  margin-top: 2px;
  font-size: 11px;
  color: var(--muted);
}
.mbtn.on {
  border-color: var(--accent);
  background: rgba(79, 125, 255, 0.14);
}
.mbtn.on b {
  color: var(--accent-ink);
}
.sh-title.sm {
  font-size: 14px;
}
.seg {
  display: flex;
  gap: 6px;
  margin-top: 10px;
}
.seg-btn {
  flex: 1;
  padding: 8px 4px;
  border-radius: 11px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--muted);
  font-size: 12px;
}
.seg-btn.on {
  color: var(--accent-ink);
  border-color: var(--accent);
  background: rgba(79, 125, 255, 0.15);
}
.ta {
  resize: vertical;
  min-height: 110px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
}
.mt {
  margin-top: 10px;
}
.mt8 {
  margin-top: 8px;
}
.tips {
  margin: 8px 0 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.85;
  color: var(--text);
}
.warn {
  border-color: rgba(255, 178, 107, 0.45);
}
.tips b {
  color: var(--accent-ink);
}
</style>
