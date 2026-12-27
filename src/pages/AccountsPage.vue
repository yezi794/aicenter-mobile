<script setup lang="ts">
// AI-Center Loomy receipt v1
/**
 * 账号页（SigninHub v3「配置」页风格）：
 * 每个渠道一张可展开卡片 —— 图标 + 名称 + 就绪胶囊 + 总开关 + 展开箭头。
 * 展开后：登录主账号 / 粘贴凭据 / 多账号管理（账号池：积分批次、临期优先、移除）/ 本机签到。
 */
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { PROVIDERS, type Provider } from '../api/providers'
import { hydrateProviderFlags, setProviderEnabled, storedEnabled } from '../api/ac/provider-flags'
import {
  addVaultItem,
  canCheckinLocally,
  checkedInToday,
  loadVault,
  brokenVaultItems,
  removeVaultItem,
  repairVaultItem,
  runVaultCheckin,
  updateVaultItem,
  providerBalanceTotal,
  refreshBalances,
  vaultFor,
  vaultItems,
  type VaultItem,
  type VaultKind,
} from '../api/vault'
import { poolOf, poolSummary, providerPoolTotal } from '../api/credits-pool'
import { isCheckinProvider } from '../api/checkin/adapters'
import BrandIcon from '../components/BrandIcon.vue'
import { captureLogin, captureSecret } from '../api/login-capture'

import { checking, checkLoomy, loomyDetail, loomyBusy } from '../api/loomy-status'
import LoomyReceipt from '../components/LoomyReceipt.vue'
const receipt = ref<{id:string;auto:boolean}|null>(null)
const router = useRouter()

const kw = ref('')
const openId = ref('')
const mode = ref<'none' | 'manage' | 'paste'>('none')
const busy = ref('')
const toast = ref('')
const pasteKind = reactive<Record<string, VaultKind>>({})
const pasteText = reactive<Record<string, string>>({})
const pasteName = reactive<Record<string, string>>({})
const enabledMap = reactive<Record<string, boolean>>({})

function loadEnabled() {
  for (const p of PROVIDERS) enabledMap[p.id] = storedEnabled(p.id)
}

function setEnabled(id: string, on: boolean) {
  enabledMap[id] = on
  // 双写 Preferences + localStorage：备份还原点保护的是 Preferences 那一份
  void setProviderEnabled(id, on)
}

const list = computed(() => {
  const q = kw.value.trim().toLowerCase()
  return PROVIDERS.filter((p) => !q || p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q))
})

/** 积分用千分位，Token 额度动辄上亿用 万/亿。 */
function bigNum(n: number, unit: 'credit' | 'token'): string {
  if (unit === 'token') {
    if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`
    if (n >= 1e4) return `${(n / 1e4).toFixed(2)} 万`
  }
  return n.toLocaleString()
}

const refreshing = ref('')

/** 单个账号的上游余额文案：优先实时读数，其次备份里的旧数，都没有就如实说读不到。 */
function accountBalance(it: VaultItem): { text: string; tone: 'ok' | 'token' | 'old' | 'none' } {
  const b = it.balance
  if (it.provider==='loomy' && checking(it.id))return {text:'正在核对官网积分',tone:'none'}
  if (!b) return { text: '余额未读', tone: 'none' }
  if (b.status === 'imported') return { text: `旧数 ${bigNum(b.amount ?? 0, b.unit ?? 'credit')}`, tone: 'old' }
  if (b.status === 'ok' && b.amount != null) {
    const tk = (b.unit ?? 'credit') === 'token'
    return { text: `${tk ? 'Token' : '上游'} ${bigNum(b.amount, tk ? 'token' : 'credit')}`, tone: tk ? 'token' : 'ok' }
  }
  return { text: '余额读不到', tone: 'none' }
}

/** 备份导入时收下的旧数（不是实时，也不是本机签到批次）。 */
function snapOf(id: string): number {
  return vaultItems.value
    .filter((x) => x.provider === id)
    .reduce((n, x) => n + (x.balance?.status === 'imported' && (x.balance.unit ?? 'credit') === 'credit' ? (x.balance.amount ?? 0) : 0), 0)
}
function snapTokenOf(id: string): number {
  return vaultItems.value
    .filter((x) => x.provider === id)
    .reduce((n, x) => n + (x.balance?.status === 'imported' && x.balance.unit === 'token' ? (x.balance.amount ?? 0) : 0), 0)
}

/** 渠道级：积分合计 / Token 合计分开。 */
function providerLine(id: string): string {
  const credit = providerBalanceTotal(id, 'credit')
  const token = providerBalanceTotal(id, 'token')
  const bits: string[] = []
  if (credit || accountsOf(id).some(a=>a.balance?.status==='ok' && a.balance.amount===0 && a.balance.unit!=='token')) bits.push(`上游 ${bigNum(credit, 'credit')} 分`)
  if (token) bits.push(`Token ${bigNum(token, 'token')}`)
  return bits.join(' · ')
}

async function refreshOneProvider(id: string): Promise<void> {
  const ids = accountsOf(id).map((x) => x.id)
  if (!ids.length) {
    toast.value = '这个渠道还没有账号可读'
    return
  }
  refreshing.value = id
  try {
    if(id==='loomy'){
      for(const accountId of ids)await checkLoomy(accountId)
      toast.value='Loomy 查询结束，请查看每个账号的余额状态'
      return
    }
    const out = await refreshBalances(ids)
    const okLine = out.lines.filter((l) => l.status === 'ok')
    const credit = providerBalanceTotal(id, 'credit')
    const token = providerBalanceTotal(id, 'token')
    toast.value = okLine.length
      ? `已读 ${okLine.length}/${ids.length} 个账号：${credit ? `积分 ${bigNum(credit, 'credit')}` : ''}${
          token ? `${credit ? '，' : ''}Token ${bigNum(token, 'token')}` : ''
        }`
      : `这 ${ids.length} 个账号的上游都没给余额（去签到页看接口原文）`
  } catch (e) {
    toast.value = e instanceof Error ? e.message : String(e)
  } finally {
    refreshing.value = ''
  }
}

async function refreshOneAccount(it: VaultItem): Promise<void> {
  refreshing.value = it.id
  try {
    if(it.provider==='loomy') {
      const reason=await checkLoomy(it.id)
      const latest=vaultItems.value.find(x=>x.id===it.id)
      toast.value=reason || (latest ? accountBalance(latest).text : '账号已变化')
      return
    }
    const out = await refreshBalances([it.id])
    const line = out.lines[0]
    toast.value =
      line?.status === 'ok'
        ? `「${it.nickname}」：${accountBalance(vaultItems.value.find(x=>x.id===it.id) ?? it).text}`
        : `「${it.nickname}」余额读不到：${line?.message ?? '上游没给'}`
  } catch (e) {
    toast.value = e instanceof Error ? e.message : String(e)
  } finally {
    refreshing.value = ''
  }
}

function accountsOf(id: string): VaultItem[] {
  return vaultFor(id)
}

function readyCount(): number {
  return PROVIDERS.filter((p) => vaultFor(p.id).length > 0).length
}

const totalAccounts = computed(() => vaultItems.value.length)
const brokenList = computed(() => brokenVaultItems())
const repairTarget = ref<VaultItem | null>(null)
const repairText = ref('')

function openRepair(item: VaultItem): void {
  repairTarget.value = item
  repairText.value = ''
}

async function doRepair(): Promise<void> {
  const item = repairTarget.value
  if (!item) return
  const plain = repairText.value.trim()
  if (!plain) return
  try {
    await repairVaultItem(item.id, plain)
    toast.value = `已修复「${item.nickname}」，凭据重新加密存好`
    repairTarget.value = null
    repairText.value = ''
  } catch (e) {
    toast.value = e instanceof Error ? e.message : String(e)
  }
}

async function dropBroken(item: VaultItem): Promise<void> {
  if (!window.confirm(`删掉「${item.nickname}」这条解不开的记录？`)) return
  await removeVaultItem(item.id)
  toast.value = '已删除'
}

function toggleOpen(id: string) {
  if (openId.value === id) {
    openId.value = ''
    mode.value = 'none'
    return
  }
  openId.value = id
  mode.value = 'none'
  toast.value = ''
}

function goAdd(p: Provider) {
  void router.push({ path: '/accounts/add', query: { provider: p.id } })
}

/** 一键直达应用内登录：登完自动抓 Cookie 入池（有旧会话时先问清楚）。 */
async function quickLogin(p: Provider, clearBefore = false): Promise<void> {
  if (busy.value) return
  busy.value = `login:${p.id}`
  toast.value = ''
  try {
    const r = await captureLogin(p.id, clearBefore)
    if (r.canceled) {
      toast.value = '已取消登录'
      return
    }
    if (!r.ok || (!r.cookie && !r.token)) {
      toast.value = '这次没读到 Cookie 或令牌：确认在登录页真正登进去了（或者点「其他方式 → 粘贴凭据」）'
      return
    }
    if (r.reused && !clearBefore) {
      const keep = window.confirm(
        `进登录页之前检测到已登录（${r.domains.join('、') || '该站点'}）。\n\n「确定」= 保存当前这个登录态；「取消」= 清掉 Cookie 重新登录别的账号`,
      )
      if (!keep) {
        busy.value = ''
        await quickLogin(p, true)
        return
      }
    }
    const savedAccount = await addVaultItem({
      provider: p.id,
      nickname: `${p.name} ${accountsOf(p.id).length + 1}`,
      kind: 'cookie',
      secret: captureSecret(r),
      note: r.verified
        ? '应用内登录自动抓取'
        : '应用内登录抓取（手动确认保存，未完全匹配登录态，请核对）',
    })
    await loadVault()
    openId.value = p.id
    if (p.id==='loomy' && savedAccount?.id) {
      mode.value='manage'
      receipt.value={id:savedAccount.id,auto:!!r.verified && !r.manualConfirmed && !r.reused}
      toast.value='Loomy 账号已保存'
      return
    }
    const cnt = r.cookie.split(';').filter(Boolean).length
    toast.value = `已抓到 ${cnt} 个 Cookie${r.token ? '和页面令牌' : ''}并加密存进本机${
      r.verified ? '' : '（未完全匹配登录态，请核对余额是否读得到）'
    }`
  } catch (e) {
    toast.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = ''
  }
}

function flash(msg: string) {
  toast.value = msg
}

function kindLabel(kind: VaultItem['kind']): string {
  return kind === 'cookie' ? 'Cookie' : kind === 'apiKey' ? 'API Key' : kind === 'json' ? 'JSON 凭据' : kind === 'anonymous' ? '匿名' : '待办'
}

function expiryLabel(item: VaultItem): string {
  const s = poolSummary(item)
  if (!s.total) return ''
  const batches = poolOf(item)
  const nextExpire = batches.length ? Math.min(...batches.map((b) => b.expireAt)) : 0
  const days = nextExpire ? Math.max(0, Math.ceil((nextExpire - Date.now()) / 86400000)) : 0
  return `本机签到池 ${s.total}${nextExpire ? ` · 最近 ${days} 天后到期` : ''}`
}

async function pasteSave(p: Provider) {
  const secret = (pasteText[p.id] ?? '').trim()
  if (!secret) {
    flash('先把 Cookie / Key 粘进来')
    return
  }
  busy.value = `paste:${p.id}`
  try {
    const kind = pasteKind[p.id] ?? (isCheckinProvider(p.id) ? 'json' : 'cookie')
    await addVaultItem({ provider: p.id, nickname: pasteName[p.id]?.trim(), kind, secret })
    pasteText[p.id] = ''
    pasteName[p.id] = ''
    flash('已加密保存到本机账号池')
    mode.value = 'manage'
  } catch (e) {
    flash(e instanceof Error ? e.message : String(e))
  } finally {
    busy.value = ''
  }
}

async function deleteAccount(item: VaultItem, p: Provider) {
  const ok = window.confirm(`从「${p.name}」账号池移除「${item.nickname}」？凭据与积分记录会一并删除。`)
  if (!ok) return
  await removeVaultItem(item.id)
  flash('已移除')
}

function renameAccount(item: VaultItem) {
  const next = window.prompt('新的账号备注名', item.nickname)
  if (next === null) return
  const n = next.trim()
  if (!n || n === item.nickname) return
  void updateVaultItem(item.id, { nickname: n })
}

async function toggleAccount(item: VaultItem) {
  await updateVaultItem(item.id, { enabled: item.enabled === false ? true : false })
}

async function checkinOne(item: VaultItem) {
  if (!canCheckinLocally(item)) {
    flash('这条凭据不是 JSON 格式，本机接口签不了；可点「网页签到」去官网')
    return
  }
  busy.value = item.id
  try {
    const r = await runVaultCheckin(item.id)
    flash(r.message || (r.status === 'success' ? '签到成功' : r.status === 'already' ? '今天已签过' : '签到失败'))
  } catch (e) {
    flash(e instanceof Error ? e.message : String(e))
  } finally {
    busy.value = ''
  }
}

async function checkinAllOf(p: Provider) {
  busy.value = `all:${p.id}`
  try {
    const items = accountsOf(p.id).filter((x) => canCheckinLocally(x) && x.enabled !== false && !checkedInToday(x))
    if (!items.length) {
      flash('没有可签的账号（要么今天签过了，要么凭据不是 JSON）')
      return
    }
    const outs: string[] = []
    for (const it of items) {
      const r = await runVaultCheckin(it.id)
      outs.push(`${it.nickname}：${r.status === 'success' ? '成功' : r.status === 'already' ? '已签' : '失败'}`)
    }
    flash(outs.join('；'))
  } finally {
    busy.value = ''
  }
}

function webCheckin(p: Provider) {
  // 直达添加页：有官网配置的显示「应用内直达登录页 · 自动抓 Cookie」，没配的走通用粘贴。
  void router.push({ path: '/accounts/add', query: { provider: p.id } })
}

onMounted(async () => {
  const focus = router.currentRoute.value.query.focus
  const focused = PROVIDERS.find(p => p.id === focus)
  if (focused) { kw.value = focused.name; openId.value = focused.id; mode.value = 'manage' }
  await hydrateProviderFlags()
  loadEnabled()
  await loadVault()
})
</script>

<template>
  <div class="sh-page">
    <LoomyReceipt v-if="receipt" :key="receipt.id" :account-id="receipt.id" :auto="receipt.auto" @close="receipt=null" />
    <header class="top">
      <div>
        <h1 class="sh-title">我的账号</h1>
        <p class="sh-sub">{{ readyCount() }} / {{ PROVIDERS.length }} 已保存 · 共 {{ totalAccounts }} 个账号（凭据只存本机）</p>
      </div>
      <span class="sh-pill ok">本机 KeyStore</span>
    </header>

    <button class="sh-btn block" @click="router.push('/account-plugins')">账号插件 · 独立网页与模型 API</button>
    <input v-model="kw" class="sh-input search" type="search" placeholder="搜索渠道，如 WorkBuddy / Trae / Qoder" />

    <p v-if="toast" class="sh-note ok toast" @click="toast = ''">{{ toast }}</p>

    <section v-if="brokenList.length" class="sh-card warn">
      <h2 class="sh-title sm">有 {{ brokenList.length }} 条凭据解不开</h2>
      <p class="sh-sub">
        解密密钥放在系统密钥库（AndroidKeyStore）。换设备或系统清了密钥时，密文可能仍在、密钥没了，这是系统设计。
        这些条目结构都留着，重新登录或重新粘贴一次就能原地修好；也可以删掉。
      </p>
      <div v-for="b in brokenList" :key="b.id" class="broken-row">
        <BrandIcon :id="b.provider" :name="b.provider" :size="28" />
        <div class="bmain">
          <div class="bname">{{ b.nickname }}</div>
          <div class="bsub">{{ b.provider }}{{ b.note ? ` · ${b.note}` : '' }}</div>
        </div>
        <button class="sh-btn" @click="openRepair(b)">重新填</button>
        <button class="sh-btn" @click="dropBroken(b)">删</button>
      </div>
      <p class="sh-sub">想整池搬家请用「我的 → 备份与恢复」导出带口令的文件，口令派生的密钥跨设备可解。</p>
    </section>

    <section v-if="repairTarget" class="sh-card">
      <h2 class="sh-title sm">重新填「{{ repairTarget.nickname }}」的凭据</h2>
      <p class="sh-sub">把 Cookie / JSON / API Key 贴进来，立刻用本机新密钥加密保存。</p>
      <textarea v-model="repairText" class="sh-input ta" rows="5" spellcheck="false" placeholder="Cookie 或 JSON 凭据"></textarea>
      <div class="dual mt">
        <button class="sh-btn primary" @click="doRepair">保存修复</button>
        <button class="sh-btn" @click="repairTarget = null">取消</button>
      </div>
    </section>

    <section
      v-for="p in list"
      :key="p.id"
      class="sh-card pcard"
      :class="{ open: openId === p.id, idle: accountsOf(p.id).length === 0 }"
    >
      <div class="prow">
        <BrandIcon :id="p.id" :name="p.name" :size="40" />
        <div class="pmain">
          <div class="pname">{{ p.name }}</div>
          <div class="pmeta">
            {{ accountsOf(p.id).length }} 个账号
            <template v-if="providerPoolTotal(p.id)"> · 签到累计 {{ providerPoolTotal(p.id) }}</template>
            <template v-if="snapOf(p.id)"> · 备份旧积分 {{ bigNum(snapOf(p.id), 'credit') }}</template>
            <template v-if="snapTokenOf(p.id)"> · 备份旧 Token {{ bigNum(snapTokenOf(p.id), 'token') }}</template>
            <template v-if="providerLine(p.id)"> · {{ providerLine(p.id) }}</template>
          </div>
        </div>
        <span class="sh-pill" :class="accountsOf(p.id).length ? 'ok' : ''">
          {{ accountsOf(p.id).length ? '已保存' : '未配置' }}
        </span>
        <button
          class="sh-switch"
          :class="{ on: enabledMap[p.id] }"
          :aria-label="`${p.name} 启用开关`"
          @click="setEnabled(p.id, !enabledMap[p.id])"
        ></button>
        <button class="arrow" :class="{ up: openId === p.id }" :aria-label="`展开 ${p.name}`" @click="toggleOpen(p.id)">⌃</button>
      </div>

      <div v-if="openId === p.id" class="pbody">
        <button class="sh-btn block login" :disabled="!!busy" @click="quickLogin(p)">
          {{ busy === `login:${p.id}` ? '登录页已打开，请在里面完成登录…' : '应用内登录（直达登录页 · 自动抓 Cookie）' }}
        </button>
        <div class="dual">
          <button class="sh-btn" :disabled="!!busy" @click="quickLogin(p, true)">换号重登（清 Cookie）</button>
          <button class="sh-btn" @click="goAdd(p)">官网 / 自定义网址 / 其他</button>
        </div>
        <div class="dual">
          <button class="sh-btn" @click="mode = mode === 'paste' ? 'none' : 'paste'">粘贴凭据（兜底）</button>
          <button class="sh-btn" :disabled="!accountsOf(p.id).length" @click="mode = mode === 'manage' ? 'none' : 'manage'">
            多账号管理（{{ accountsOf(p.id).length }}）
          </button>
        </div>

        <div v-if="mode === 'paste'" class="paste">
          <div class="seg">
            <button
              v-for="k in (['cookie', 'json', 'apiKey'] as VaultKind[])"
              :key="k"
              class="seg-btn"
              :class="{ on: (pasteKind[p.id] ?? (isCheckinProvider(p.id) ? 'json' : 'cookie')) === k }"
              @click="pasteKind[p.id] = k"
            >
              {{ kindLabel(k) }}
            </button>
          </div>
          <input v-model="pasteName[p.id]" class="sh-input mb" placeholder="备注名（可选，例如 主号 / 小号 2）" />
          <textarea
            v-model="pasteText[p.id]"
            class="sh-input ta"
            rows="4"
            :placeholder="isCheckinProvider(p.id) ? '粘贴签到凭证 JSON，例如 {&quot;token&quot;:&quot;…&quot;}' : '粘贴 Cookie 或 API Key（只存在本机）'"
          ></textarea>
          <button class="sh-btn primary block" :disabled="busy === `paste:${p.id}`" @click="pasteSave(p)">
            {{ busy === `paste:${p.id}` ? '加密保存中…' : '保存到账号池' }}
          </button>
        </div>

        <div v-if="mode === 'manage'" class="mana">
          <ul class="accts">
            <li v-for="it in accountsOf(p.id)" :key="it.id" class="acct" :class="{ off: it.enabled === false }">
              <div class="arow">
                <button class="aname" @click="renameAccount(it)">{{ it.nickname }}</button>
                <span class="sh-pill" :class="it.enabled === false ? '' : 'ok'">{{ it.enabled === false ? '停用' : '启用' }}</span>
                <button class="sh-switch sm" :class="{ on: it.enabled !== false }" @click="toggleAccount(it)"></button>
              </div>
              <div class="ameta">
                <span class="bal" :class="accountBalance(it).tone">{{ accountBalance(it).text }}</span>
                <span v-if="poolSummary(it).total && it.provider !== 'loomy'" class="bal ok">签到累计 {{ poolSummary(it).total }}</span>
<span v-if="it.provider==='loomy' && !checking(it.id) && loomyDetail(it)" class="loomy-breakdown">{{ loomyDetail(it) }}</span>
                <span>{{ kindLabel(it.kind) }}</span>
                <span v-if="poolSummary(it).total">{{ expiryLabel(it) }}</span>
                <span v-if="it.lastCheckin">上次：{{ it.lastCheckin.status === 'success' ? '成功' : it.lastCheckin.status === 'already' ? '已签' : '失败' }} {{ it.lastCheckin.message || '' }}</span>
              </div>
              <div class="aops">
                <button class="sh-btn" :disabled="refreshing === it.id || checking(it.id) || it.enabled===false || !enabledMap[p.id]" @click="refreshOneAccount(it)">
                  {{ refreshing === it.id || checking(it.id) ? '读余额…' : '刷新余额' }}
                </button>
                <button v-if="isCheckinProvider(p.id)" class="sh-btn" :disabled="busy === it.id" @click="checkinOne(it)">
                  {{ busy === it.id ? '签到中…' : checkedInToday(it) ? '今日已签 · 再查' : '查签到状态 / 签到' }}
                </button>
                <button class="sh-btn danger" @click="deleteAccount(it, p)">移除</button>
              </div>
            </li>
          </ul>
          <p v-if="!accountsOf(p.id).length" class="sh-sub">还没有账号，点上面「登录主账号」或「粘贴凭据」。</p>
          <div class="dual mt">
            <button class="sh-btn" :disabled="refreshing === p.id || !enabledMap[p.id] || (p.id==='loomy' && loomyBusy)" @click="refreshOneProvider(p.id)">
              {{ refreshing === p.id ? '读上游余额…' : '刷新本渠道余额' }}
            </button>
            <button v-if="isCheckinProvider(p.id)" class="sh-btn ok" :disabled="busy === `all:${p.id}`" @click="checkinAllOf(p)">
              {{ busy === `all:${p.id}` ? '签到中…' : '全部账号一键签到' }}
            </button>
            <button class="sh-btn" @click="webCheckin(p)">网页签到入口</button>
          </div>
        </div>

        <p class="sh-sub foot">
          {{ isCheckinProvider(p.id) ? '本机签到：用你存的 JSON 凭据直接调官方接口，积分入账号积分池，消费时先用临期的。' : '该渠道暂无公开的签到接口，可用「网页签到入口」打开官网；凭据照样进账号池管理。' }}
        </p>
      </div>
    </section>

    <p v-if="!list.length" class="sh-sub" style="text-align: center; padding: 20px 0">没有匹配的渠道</p>
  </div>
</template>

<style scoped>
.bal {
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid var(--line);
  font-variant-numeric: tabular-nums;
}
.bal.ok {
  color: #9fe6bd;
  border-color: rgba(60, 200, 130, 0.4);
}
.bal.token {
  color: #7fd4c1;
  border-color: rgba(90, 210, 190, 0.4);
}
.bal.old {
  color: #ffcf6b;
  border-color: rgba(255, 190, 80, 0.35);
}
.bal.none {
  color: var(--muted);
}

.top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
  margin: 6px 2px 10px;
}
.search {
  margin-bottom: 10px;
}
.toast {
  cursor: pointer;
  margin: 0 0 10px;
}
.pcard {
  padding: 12px 13px;
  margin-bottom: 10px;
}
.prow {
  display: flex;
  align-items: center;
  gap: 9px;
}
.picon {
  flex: none;
  width: 38px;
  height: 38px;
  border-radius: 11px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 800;
  font-size: 16px;
  color: #fff;
  background: linear-gradient(135deg, #22c58b, #10a37f);
}
.picon.empty {
  background: linear-gradient(135deg, #2a3a5f, #1a2744);
  color: var(--muted);
}
.pmain {
  flex: 1;
  min-width: 0;
}
.pname {
  font-size: 14.5px;
  font-weight: 650;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pmeta {
  margin-top: 2px;
  font-size: 11px;
  color: var(--muted);
}
.arrow {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--muted);
  font-size: 12px;
  line-height: 1;
  transition: transform 0.15s ease;
}
.arrow.up {
  transform: rotate(180deg);
  color: var(--accent-ink);
  border-color: var(--accent);
}
.pbody {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px dashed var(--line);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.login {
  background: linear-gradient(135deg, rgba(34, 197, 139, 0.28), rgba(34, 197, 139, 0.1));
  border-color: rgba(34, 197, 139, 0.5);
  color: #b9ffe3;
  font-weight: 650;
}
.dual {
  display: flex;
  gap: 8px;
}
.dual > * {
  flex: 1;
}
.mt {
  margin-top: 8px;
}
.paste {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: 14px;
  background: var(--tile);
  border: 1px solid var(--line);
}
.seg {
  display: flex;
  gap: 6px;
}
.seg-btn {
  flex: 1;
  padding: 7px 4px;
  border-radius: 10px;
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
.mb {
  margin-bottom: 0;
}
.ta {
  resize: vertical;
  min-height: 84px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
}
.mana {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.accts {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.acct {
  padding: 10px;
  border-radius: 13px;
  border: 1px solid var(--line);
  background: var(--tile);
}
.acct.off {
  opacity: 0.62;
}
.arow {
  display: flex;
  align-items: center;
  gap: 8px;
}
.aname {
  flex: 1;
  min-width: 0;
  text-align: left;
  border: none;
  background: transparent;
  padding: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
.ameta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  margin-top: 5px;
  font-size: 11px;
  color: var(--muted);
}
.aops {
  display: flex;
  gap: 6px;
  margin-top: 8px;
}
.aops > * {
  flex: 1;
  padding: 7px 4px;
  font-size: 11.5px;
}
.foot {
  margin: 2px 0 0;
}
.warn {
  border-color: rgba(255, 178, 107, 0.45);
}
.broken-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 0;
  border-top: 1px solid var(--line);
}
.bmain {
  min-width: 0;
  flex: 1;
}
.bname {
  font-size: 13px;
  font-weight: 700;
}
.bsub {
  font-size: 11px;
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ta {
  resize: vertical;
  min-height: 96px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
}
.loomy-breakdown { flex-basis:100%; white-space:normal; overflow-wrap:anywhere; color:var(--text); line-height:1.6; }
</style>
