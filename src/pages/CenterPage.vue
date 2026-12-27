<script setup lang="ts">
/**
 * 对账与提醒（Plus 版）：余额 / 扣减 / 到期 / 隐私 / 共享 五个页签。
 *
 * 原则：只动本机账本 —— 扣减只扣积分池、先扣最早到期批次，Token 永远不折算成积分；
 * 诊断导出只含分类与计数，没有账号名和响应原文。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { Clipboard } from '@capacitor/clipboard'
import { PROVIDERS, providerName } from '../api/providers'
import { hasBalanceProbe } from '../api/checkin/adapters'
import { loadVault, refreshBalances, vaultItems, type VaultDebit, type VaultItem } from '../api/vault'
import { storedEnabled, hydrateProviderFlags } from '../api/ac/provider-flags'
import { acPost, isPosted } from '../api/ac/post'
import { calendar, debit, diagnostic, overview, receiptKey, type Receipt } from '../api/ac/finance'
import { gatewayUsageLog } from '../api/gateway'
import { mergeUsage, usageEntries } from '../api/usage-ledger'

interface ClientRow {
  id: string
  name: string
  used: string
  limit: string
  until: string
  state: string
}

interface MobileControlsPlugin {
  status(): Promise<{ secure: boolean; enforcing: boolean }>
  clients(): Promise<{ rows: ClientRow[] }>
  issue(options: { label: string; calls: number; hours: number }): Promise<{ id: string }>
  revoke(options: { id: string }): Promise<{ revoked: boolean }>
}

const router = useRouter()
const pluginName = 'MobileControls'
const Native =
  Capacitor.isNativePlatform() && Capacitor.isPluginAvailable(pluginName)
    ? registerPlugin<MobileControlsPlugin>(pluginName)
    : null

const TABS = ['余额', '扣减', '到期', '隐私', '共享']

const tab = ref(0)
const toast = ref('')
const busy = ref(false)
const rows = ref<Receipt[]>([])
const now = ref(Date.now())
const lim = ref(30)
const showRaw = ref(false)
const state = ref({ secure: false, enforcing: false })
const clients = ref<ClientRow[]>([])
let timer: ReturnType<typeof setInterval> | undefined

const nameOf = (provider: string): string => providerName(provider)
const heading = (a: VaultItem): string => a.nickname || nameOf(a.provider)
const dt = (t: number): string =>
  Number.isFinite(t) && t > 0 ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '暂无时间'
const fmt = (n: number | null | undefined): string =>
  Number.isFinite(n as number) ? (n as number).toLocaleString('zh-CN', { maximumFractionDigits: 6 }) : '—'

async function work(fn: () => Promise<void>): Promise<void> {
  if (busy.value) return
  busy.value = true
  toast.value = ''
  try {
    await fn()
    now.value = Date.now()
  } catch (e) {
    toast.value = e instanceof Error ? `操作未完成：${e.message}` : '操作未完成。请核对本机存储或返回后重试。'
  } finally {
    busy.value = false
  }
}

async function inspect(): Promise<void> {
  if (!Native) return
  try {
    state.value = await Native.status()
    clients.value = (await Native.clients()).rows || []
  } catch {
    state.value = { secure: false, enforcing: false }
  }
}

async function scan(): Promise<void> {
  await loadVault()
  const [local, gw] = await Promise.all([usageEntries(), gatewayUsageLog()])
  rows.value = mergeUsage(local, gw)
  const count = await acPost(rows.value)
  if (count) toast.value = `已核对并登记 ${count} 笔明确回执`
}

async function retry(ids: string[]): Promise<void> {
  const r = await refreshBalances(ids)
  toast.value = `读取 ${r.lines.length} 个账号，成功 ${r.ok} 个。${r.skipped ? `跳过 ${r.skipped} 个。` : ''}`
}

/* ---------------- 余额 ---------------- */

const overviewData = computed(() => overview(vaultItems.value, hasBalanceProbe, storedEnabled, now.value))

const balanceRows = computed(() =>
  overviewData.value.rows
    .slice()
    .sort((a, b) => Number(a.state.startsWith('已核对')) - Number(b.state.startsWith('已核对'))),
)

/* ---------------- 扣减 ---------------- */

const history = computed(() => {
  const out: Array<{ a: VaultItem; d: VaultDebit }> = []
  for (const a of vaultItems.value) for (const d of a.debits ?? []) out.push({ a, d })
  return out.sort((x, y) => y.d.at - x.d.at)
})

interface PendingRow {
  row: Receipt
  reason: string
  candidates: VaultItem[]
}

const pending = computed<PendingRow[]>(() => {
  return rows.value
    .filter((r) => !r.failed && !isPosted(r) && (r.conflict || r.credits == null || r.credits > 0))
    .map((r) => {
      const candidates = vaultItems.value.filter(
        (a) => a.provider === r.provider && (!r.accountId || a.id === r.accountId),
      )
      const reason = r.conflict
        ? '回执冲突'
        : r.credits == null
          ? '未报告积分'
          : !receiptKey(r)
            ? '无共同请求 ID，暂不分配'
            : !candidates.length
              ? '未匹配账号'
              : r.creditUnit && r.creditUnit !== 'credit'
                ? '单位不是积分'
                : '核对官方回执后选账号'
      return { row: r, reason, candidates }
    })
})

async function assign(row: Receipt, a: VaultItem): Promise<void> {
  const preview = debit(vaultItems.value, row, a.id, true)
  if (!preview.ok) {
    toast.value = preview.reason
    return
  }
  const parts = preview.log.parts.map((m) => `${dt(m.createdAt)} 的批次 −${fmt(m.amount)}`).join('\n')
  const ok = window.confirm(
    `确认这笔是 ${heading(a)} 的积分消费？\n${row.model} · ${fmt(preview.log.amount)} 分\n${parts}\n只调整本机账本，不会向渠道扣款。`,
  )
  if (!ok) return
  const n = await acPost([row], a.id)
  toast.value = n === 1 ? `本机已登记 ${fmt(preview.log.amount)} 分。` : '记录已变化，请重读账本'
  now.value = Date.now()
}

/* ---------------- 到期 ---------------- */

const days = computed(() => calendar(vaultItems.value, now.value))
const soonTotal = computed(() =>
  days.value
    .flatMap((d) => d.rows)
    .filter((b) => b.at - now.value <= 604800000)
    .reduce((n, b) => n + b.amount, 0),
)

/* ---------------- 隐私 ---------------- */

const diagnosticText = computed(() =>
  diagnostic(
    vaultItems.value,
    new Set(PROVIDERS.map((p) => p.id)),
    hasBalanceProbe,
    storedEnabled,
    now.value,
  ),
)

/* ---------------- 共享 ---------------- */

const CLIENT_STATE: Record<string, string> = {
  active: '有效',
  exhausted: '已用尽',
  expired: '已过期',
  revoked: '已撤销',
}

async function issue(): Promise<void> {
  if (!Native || !state.value.enforcing || !state.value.secure) return
  const label = (window.prompt('客户端名称（例如我的平板）') || '').trim()
  if (!label) return
  const calls = Number(window.prompt('有效期内最多接受多少次对话？', '50'))
  const hours = Number(window.prompt('有效时长（小时）', '24'))
  if (!Number.isInteger(calls) || calls <= 0 || calls > 100000 || !Number.isInteger(hours) || hours < 1 || hours > 8760) {
    toast.value = '请输入 1–100000 次和 1–8760 小时'
    return
  }
  if (!window.confirm(`${label} · ${calls} 次 · ${hours} 小时。新密钥将仅复制一次到系统剪贴板，确认签发？`)) return
  await work(async () => {
    await Native!.issue({ label, calls, hours })
    await inspect()
    toast.value = '已复制新密钥。请在自己的客户端中使用，粘贴后清理剪贴板。'
  })
}

async function revoke(c: ClientRow): Promise<void> {
  if (!Native || !window.confirm(`撤销「${c.name}」后将停止受理此客户端的新请求，确认撤销？`)) return
  await work(async () => {
    const r = await Native!.revoke({ id: c.id })
    await inspect()
    toast.value = r.revoked ? '已撤销' : '该客户端已无有效授权'
  })
}

/* ---------------- 生命周期 ---------------- */

function go(path: string): void {
  void router.push(path)
}

function pick(i: number): void {
  tab.value = i
  toast.value = ''
  lim.value = 30
  if (i > 2) void inspect()
}

onMounted(async () => {
  timer = setInterval(() => (now.value = Date.now()), 60000)
  await hydrateProviderFlags()
  void inspect()
  await work(scan)
})

onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})
</script>

<template>
  <section class="acx">
    <div class="bar">
      <h1>对账与提醒</h1>
      <button class="link" @click="go('/home')">回首页</button>
    </div>

    <div class="seg">
      <button v-for="(s, i) in TABS" :key="s" :class="i === tab ? 'active' : ''" @click="pick(i)">{{ s }}</button>
    </div>

    <p v-if="busy" class="sub">正在核对本机数据…</p>
    <div v-else-if="toast" class="warning">{{ toast }}</div>

    <!-- 余额 -->
    <template v-if="tab === 0">
      <section class="box">
        <h2>过去 24 小时核对覆盖</h2>
        <div class="metric">{{ overviewData.good }} / {{ overviewData.eligible }} 个账号</div>
        <p class="sub">
          最近核对 {{ dt(overviewData.latest) }}
          不含停用、未配置和无接口的账号。
        </p>
        <div class="actions">
          <button class="active" :disabled="busy || !overviewData.retry.length" @click="work(() => retry(overviewData.retry))">
            重试待核对项
          </button>
          <button class="link" :disabled="busy" @click="go('/accounts')">账号管理</button>
        </div>
      </section>

      <section class="box">
        <h2>余额状态</h2>
        <p v-if="!balanceRows.length" class="sub">还没有账号。</p>
        <div v-for="{ account, state: st } in balanceRows" :key="account.id" class="item">
          <div class="bar"><strong>{{ heading(account) }}</strong><span class="chip">{{ st }}</span></div>
          <p class="sub">
            {{ nameOf(account.provider) }} ·
            {{ account.balance?.unit === 'token' ? 'Token' : account.balance?.unit === 'credit' ? '积分' : '未标单位' }}
            {{ fmt(account.balance?.amount) }} · {{ dt(account.balance?.at ?? 0) }}
          </p>
          <button
            v-if="overviewData.retry.includes(account.id) || st.startsWith('已核对')"
            class="link"
            :disabled="busy"
            @click="work(() => retry([account.id]))"
          >
            刷新此号
          </button>
        </div>
      </section>
    </template>

    <!-- 扣减 -->
    <template v-else-if="tab === 1">
      <section class="box">
        <h2>待核对 {{ pending.length }} 笔</h2>
        <p class="sub">
          仅扣本机积分池。先用最早到期的批次，同到期时间先用早领的。不将 Token 折算为积分。
        </p>
        <button class="active" :disabled="busy" @click="work(scan)">重读用量并核对</button>
        <div v-for="{ row, reason, candidates } in pending.slice(0, lim)" :key="row.rowId || `${row.at}-${row.model}`" class="item">
          <div class="bar"><strong>{{ row.model }}</strong><span class="chip">{{ fmt(row.credits) }} 分</span></div>
          <p class="sub">{{ nameOf(row.provider) }} · {{ dt(row.at) }} {{ reason }}</p>
          <div v-if="reason.startsWith('核对')" class="actions">
            <button v-for="a in candidates" :key="a.id" class="link" :disabled="busy" @click="assign(row, a)">
              {{ heading(a) }}
            </button>
          </div>
        </div>
        <button v-if="pending.length > lim" class="link" @click="lim += 30">再显示 30 条</button>
      </section>

      <section class="box">
        <h2>账号扣减流水 · {{ history.length }} 笔</h2>
        <p v-if="!history.length" class="sub">暂无已确认的扣减。</p>
        <div v-for="{ a, d } in history.slice(0, lim)" :key="d.key || `${a.id}-${d.at}`" class="item">
          <div class="bar"><strong>{{ heading(a) }}</strong><span class="chip">−{{ fmt(d.amount) }} 分</span></div>
          <p class="sub">{{ dt(d.at) }} · {{ d.model }} · {{ d.method === 'confirmed' ? '手动确认' : '上游回执' }}</p>
          <details>
            <summary>分配到 {{ d.parts.length }} 个批次</summary>
            <p class="sub">请求 {{ d.requestId }}</p>
            <p v-for="(p, i) in d.parts" :key="i" class="sub">{{ dt(p.createdAt) }} 领入 · 本次用 {{ fmt(p.amount) }} 分</p>
          </details>
        </div>
        <button v-if="history.length > lim" class="link" @click="lim += 30">更多流水</button>
      </section>
    </template>

    <!-- 到期 -->
    <template v-else-if="tab === 2">
      <section class="box">
        <h2>未来 7 天到期</h2>
        <div class="metric">{{ fmt(soonTotal) }} 分</div>
        <p class="sub">首页自动提示。仅统计仍有余额的有限期批次，估算日期须以渠道为准。</p>
      </section>
      <section v-for="d in days" :key="d.day" class="box">
        <div class="bar"><h2>{{ d.day }}</h2><span class="chip">{{ fmt(d.total) }} 分</span></div>
        <div v-for="b in d.rows" :key="`${b.provider}-${b.at}-${b.amount}`" class="item">
          <div class="bar"><strong>{{ b.nickname || nameOf(b.provider) }}</strong><strong>{{ fmt(b.amount) }} 分</strong></div>
          <p class="sub">{{ nameOf(b.provider) }} · {{ dt(b.at) }}{{ b.estimated ? ' · 本机估算' : ' · 上游日期' }}</p>
        </div>
      </section>
      <p v-if="!days.length" class="sub">暂无有明确到期日的可用批次。</p>
    </template>

    <!-- 隐私 -->
    <template v-else-if="tab === 3">
      <section class="box">
        <h2>脱敏诊断</h2>
        <p class="sub">
          只包含版本、生成时间、渠道代号、状态分类、HTTP 状态和数量。无账号名、请求正文或原始响应。
        </p>
        <div class="actions">
          <button
            class="active"
            :disabled="busy"
            @click="work(async () => { await Clipboard.write({ string: diagnosticText }); toast = '已复制脱敏诊断' })"
          >
            复制诊断摘要
          </button>
          <button class="link" @click="showRaw = !showRaw">预览</button>
        </div>
        <pre v-if="showRaw" style="white-space: pre-wrap; font-size: 12px">{{ diagnosticText }}</pre>
      </section>
      <section class="box">
        <h2>屏幕隐私</h2>
        <p class="sub">
          截屏限制与后台遮挡已关闭，可正常截屏、录屏和切换应用。
        </p>
        <button class="link" @click="go('/backup')">备份与恢复</button>
      </section>
    </template>

    <!-- 共享 -->
    <template v-else>
      <template v-if="Native && (state.enforcing || clients.length)">
        <section class="box">
          <h2>独立客户端</h2>
          <p class="sub">
            {{ state.enforcing ? '限额按已受理的请求数计，重试须沿用同一请求编号。' : '本机授权入口未启用，仅可核对和撤销。' }}
          </p>
          <div class="actions">
            <button class="active" :disabled="busy || !state.enforcing || !state.secure" @click="issue">签发并复制</button>
            <button class="link" :disabled="busy" @click="work(inspect)">刷新</button>
          </div>
          <div v-for="c in clients" :key="c.id" class="item">
            <div class="bar"><strong>{{ c.name }}</strong><span class="chip">{{ CLIENT_STATE[c.state] || '待核对' }}</span></div>
            <p class="sub">已受理 {{ c.used }} / {{ c.limit }} 次 · 到期 {{ dt(Number(c.until)) }}</p>
            <button v-if="c.state !== 'revoked'" class="link" :disabled="busy" @click="revoke(c)">撤销</button>
          </div>
        </section>
      </template>
      <template v-else>
        <section class="box">
          <h2>共享范围</h2>
          <p class="sub">
            此安装包保留原网关。现有网关 Key 仍是共享凭据。独立客户端、限次与撤销需在授权服务接入后生效。
          </p>
          <button class="link" @click="go('/gateway')">查看本机网关</button>
        </section>
        <section class="box">
          <h2>客户端隔离</h2>
          <p class="sub">
            部署随附授权服务后，可逐台签发、查看剩余次数、设置失效时间及撤销。请勿向客户端分发上游或主网关密钥。
          </p>
        </section>
      </template>
    </template>
  </section>
</template>
