<script setup lang="ts">
// AI-Center Loomy receipt v1
/**
 * 首页（Plus 版布局）：额度双栏 + 六个快捷入口 + 渠道目录（可筛可搜）。
 *
 * 一直不变的规矩：
 *  1. 积分与 Token **分两栏**，永远不相加；没读到就显示「—」，不补零；
 *  2. 本机积分池与本机签到记账单独一块，跟上游实时余额分开写；
 *  3. 渠道目录只做「指路」，官方页面由系统浏览器打开（见 `components/OfficialEntry.vue`）。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { PROVIDERS } from '../api/providers'
import { CHECKIN_SPECS, hasBalanceProbe } from '../api/checkin/adapters'
import { balanceSummary, checkedInToday, loadVault, pointsToday, refreshBalances, vaultItems } from '../api/vault'
import { poolSummary } from '../api/credits-pool'
import { homeNotice } from '../api/ac/finance'
import { acPost } from '../api/ac/post'
import { getSite } from '../api/ac/official'
import { hydrateProviderFlags, storedEnabled } from '../api/ac/provider-flags'
import { mergeUsage, usageEntries } from '../api/usage-ledger'
import { gatewayUsageLog } from '../api/gateway'
import BrandIcon from '../components/BrandIcon.vue'

const router = useRouter()

const CHECKIN_IDS = new Set<string>(CHECKIN_SPECS.map((s) => s.id))
const canCheckin = (id: string): boolean => CHECKIN_IDS.has(id)

const now = ref(Date.now())
const keyword = ref('')
import { loomyBusy } from '../api/loomy-status'
const tab = ref(0)
const busy = ref(false)
const msg = ref('')
let timer: ReturnType<typeof setInterval> | undefined

const FILTERS = ['全部', '已添加', '可签到', '可查余额']

const accounts = computed(() => vaultItems.value)
const sums = computed(() => balanceSummary())

const poolTotal = computed(() => accounts.value.reduce((n, a) => n + poolSummary(a, now.value).total, 0))
const todayPoints = computed(() => accounts.value.reduce((n, a) => n + pointsToday(a), 0))
const signedToday = computed(
  () => accounts.value.filter((a) => checkedInToday(a) && storedEnabled(a.provider) && a.enabled !== false).length,
)

/** 备份带来的旧数只当快照展示，不进实时合计。 */
const oldNote = computed(() => {
  const snap = sums.value.snap
  if (!snap.count) return ''
  const parts: string[] = []
  const fmt = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 6 })
  if (snap.credit.count) parts.push(`积分 ${fmt(snap.credit.total)}（${snap.credit.count} 个号）`)
  if (snap.token.count) parts.push(`Token ${fmt(snap.token.total)}（${snap.token.count} 个号）`)
  if (snap.unitless.count) parts.push(`未标单位 ${snap.unitless.count} 条（不计数值）`)
  return `备份里的旧数快照：${parts.join(' · ')}，只作快照不进实时合计；点「刷新余额」换成上游实时值`
})

const notice = computed(() => homeNotice(accounts.value, now.value))

const countByProvider = computed(() => {
  const m = new Map<string, number>()
  for (const item of accounts.value) m.set(item.provider, (m.get(item.provider) ?? 0) + 1)
  return m
})

const list = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  return PROVIDERS.filter((p) => {
    const hit = [true, countByProvider.value.has(p.id), canCheckin(p.id), hasBalanceProbe(p.id)][tab.value]
    if (!hit) return false
    if (!q) return true
    return `${p.id} ${p.name} ${getSite(p.id)?.host ?? ''}`.toLowerCase().includes(q)
  })
})

function fmt(n: number): string {
  return Number.isFinite(n) ? n.toLocaleString('zh-CN', { maximumFractionDigits: 6 }) : '—'
}

function amount(n: number): string {
  if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`
  if (n >= 1e4) return `${(n / 1e4).toFixed(2)} 万`
  return fmt(n)
}

function time(ts: number): string {
  if (!ts) return '尚未读到'
  return new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function subOf(id: string): string {
  return [getSite(id)?.kind, canCheckin(id) ? '可签到' : '', hasBalanceProbe(id) ? '可查余额' : '']
    .filter(Boolean)
    .join(' · ')
}

async function refresh(): Promise<void> {
  if (busy.value || loomyBusy.value) return
  busy.value = true
  msg.value = ''
  try {
    const result = await refreshBalances()
    msg.value = result.lines.length
      ? `已读到 ${result.ok} / ${result.lines.length} 个账号。详情见对账与提醒。`
      : '暂无可查询账号。请先添加支持余额查询的账号。'
    await postPending()
  } catch (e) {
    msg.value = e instanceof Error ? e.message : '本次更新未完成，请稍后重试。'
  } finally {
    busy.value = false
  }
}

/** 把本机账本 + 网关账本合一次，有明确回执的当场入账（离线，不联网）。 */
async function postPending(): Promise<void> {
  try {
    const [app, gw] = await Promise.all([usageEntries(), gatewayUsageLog()])
    const merged = mergeUsage(app, gw)
    if (merged.length) await acPost(merged)
  } catch {
    /* 入账失败不影响读数 */
  }
}

function go(path: string): void {
  void router.push(path)
}

function openProvider(id: string): void {
  void router.push({ path: '/accounts/add', query: { provider: id } })
}

const SHORTCUTS: Array<[string, string, string]> = [
  ['chat', '免费对话', '/chat'],
  ['tick', '一键签到', '/checkin'],
  ['plus', '新增账号', '/accounts/add'],
  ['nodes', '本机网关', '/gateway'],
  ['chart', '用量明细', '/usage'],
  ['box', '备份恢复', '/backup'],
]

const dateLine = computed(() =>
  new Date(now.value).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' }),
)

onMounted(async () => {
  timer = setInterval(() => (now.value = Date.now()), 60000)
  try {
    await hydrateProviderFlags()
    await loadVault()
    await postPending()
  } catch {
    msg.value = '账号记录读取失败，请保留本机数据并核对备份。'
  }
})

onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})
</script>

<template>
  <main class="au">
    <div class="au-top">
      <div class="au-word">
        <div class="au-logo"><span /><span /></div>
        <div>
          <h1>AI Center</h1>
          <p>{{ dateLine }}</p>
        </div>
      </div>
      <button class="au-refresh" :disabled="busy || loomyBusy" @click="refresh">
        <span class="au-ico refresh" />{{ busy ? '更新中' : '刷新余额' }}
      </button>
    </div>

    <section class="au-hero">
      <div class="au-title"><span>我的额度</span><span class="au-live">上次查询</span></div>
      <div class="au-totals">
        <div class="au-num credit">
          <div class="au-caption"><span class="au-dot" /><span>积分余额</span></div>
          <div class="up-num">
            <template v-if="sums.credit.count">{{ fmt(sums.credit.total) }}<small> 分</small></template>
            <template v-else>—</template>
          </div>
          <div class="au-meta">
            {{ sums.credit.count ? `${sums.credit.count} 个账号 · ${time(sums.credit.latest)}` : '尚未读到' }}
          </div>
        </div>
        <div class="au-num token">
          <div class="au-caption"><span class="au-dot" /><span>Token 额度</span></div>
          <div class="up-num">
            <template v-if="sums.token.count">{{ amount(sums.token.total) }}</template>
            <template v-else>—</template>
          </div>
          <div class="au-meta">
            {{ sums.token.count ? `${sums.token.count} 个账号 · ${time(sums.token.latest)}` : '尚未读到' }}
          </div>
        </div>
      </div>
      <div v-if="oldNote" class="au-old">{{ oldNote }}</div>
      <div class="au-pool">
        <span>本机积分池 {{ fmt(poolTotal) }}</span>
        <span>今日已记 +{{ fmt(todayPoints) }}</span>
      </div>
    </section>

    <div v-if="loomyBusy" class="au-notice">正在核对 Loomy 官网积分…</div>
    <div v-if="msg" class="au-notice">{{ msg }}</div>

    <div class="au-stats">
      <div class="au-stat"><b>{{ PROVIDERS.length }}</b><span>接入渠道</span></div>
      <div class="au-stat"><b>{{ accounts.length }}</b><span>已存账号</span></div>
      <div class="au-stat"><b>{{ signedToday }}</b><span>今日已签</span></div>
    </div>

    <button class="ac-link" @click="go('/center')">
      <div class="au-row"><span class="au-ico calendar" /><strong>对账与提醒</strong></div>
      <small>{{ notice }}</small>
    </button>

    <div class="au-tools">
      <button v-for="[icon, text, path] in SHORTCUTS" :key="icon" class="au-tool" @click="go(path)">
        <span :class="`au-ico ${icon}`" /><span>{{ text }}</span>
      </button>
    </div>

    <div class="au-listhead">
      <h2>渠道</h2>
      <span>{{ list.length }} / {{ PROVIDERS.length }}</span>
    </div>

    <div class="au-search">
      <span class="au-ico search" />
      <input v-model="keyword" type="search" placeholder="按名称或官网域名搜索" />
    </div>

    <div class="au-filters">
      <button v-for="(t, i) in FILTERS" :key="t" :class="i === tab ? 'sel' : ''" @click="tab = i">{{ t }}</button>
    </div>

    <div class="au-catalog">
      <button v-for="p in list" :key="p.id" class="au-provider" @click="openProvider(p.id)">
        <BrandIcon :id="p.id" :name="p.name" :size="34" />
        <div class="au-copy">
          <b>{{ p.name }}</b>
          <span>{{ subOf(p.id) }}</span>
        </div>
        <span class="au-count">{{ countByProvider.get(p.id) ? `${countByProvider.get(p.id)} 个` : '＋' }}</span>
      </button>
    </div>

    <div v-if="!list.length" class="au-empty">
      {{ tab === 1 && !keyword ? '尚未添加账号。点「全部」选择渠道。' : '没有符合条件的渠道' }}
    </div>
  </main>
</template>
