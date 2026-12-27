<script setup lang="ts">
/**
 * 用量：读本机账本（`usage-ledger.ts`），不经任何 Hub。
 * 一行 = 一次真实调用：谁（渠道 + 账号）、哪个模型、进/出多少 token、扣了多少积分。
 * 积分和 token 分两列，永不相加 —— 上游没回积分就显示「—」，不当 0。
 */
import { computed, onMounted, ref } from 'vue'
import { providerName } from '@/api/providers'
import { clearGatewayUsageLog, gatewayUsageLog } from '@/api/gateway'
import {
  byAccount,
  byDay,
  byModel,
  clearUsage,
  deleteUsageRow,
  mergeUsage,
  usageEntries,
  type UsageEntry,
  type UsageRow,
} from '@/api/usage-ledger'
import { acPost } from '@/api/ac/post'
import { ambiguous } from '@/api/ac/finance'

const loading = ref(false)
const errorMsg = ref('')
const infoMsg = ref('')
const tab = ref<'account' | 'model' | 'day' | 'detail'>('account')
const srcFilter = ref<'all' | 'chat' | 'gateway' | 'ofm'>('all')
const list = ref<UsageEntry[]>([])
const localRowIds = ref<Set<string>>(new Set())

const SOURCE_LABEL: Record<UsageEntry['source'], string> = {
  chat: 'App 对话',
  gateway: '外部调用',
  ofm: '免费通道',
}

function fmt(n: number | undefined): string {
  const v = n ?? 0
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`
  if (v >= 1000) return `${(v / 1000).toFixed(1)}K`
  return String(v)
}

function fmtCredit(v: number | null | undefined): string {
  if (v == null) return '—'
  if (Math.abs(v) >= 10000) return `${(v / 10000).toFixed(2)} 万`
  return `${Math.round(v * 100) / 100}`
}

function fmtTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

async function load() {
  loading.value = true
  errorMsg.value = ''
  try {
    const [local, native] = await Promise.all([usageEntries(), gatewayUsageLog()])
    localRowIds.value = new Set(local.map((r) => r.rowId).filter((x): x is string => !!x))
    /* 按「请求编号」合并去重；合完顺手入账（只认有账号、单位是积分的回执）。 */
    const merged = mergeUsage(local, native)
    await acPost(merged)
    list.value = merged
    infoMsg.value = list.value.length
      ? ''
      : '本机还没有调用记录：先在「对话」里发一条，或让外部客户端打一次本机 /v1。'
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

const filtered = computed(() =>
  srcFilter.value === 'all' ? list.value : list.value.filter((e) => e.source === srcFilter.value),
)

/** 本机与网关混着、又缺统一编号或回执打架时，合计不可信 —— 停掉合计只列明细。 */
const mixed = computed(() => ambiguous(filtered.value))

const totals = computed(() => {
  const t = { calls: 0, prompt: 0, completion: 0, total: 0, credits: 0, creditsKnown: 0, errors: 0, last: 0, knownUsage: 0, unknownUsage: 0 }
  for (const e of filtered.value) {
    t.calls += 1
    if (e.usageKnown !== false) {
      t.knownUsage += 1
      t.prompt += e.prompt
      t.completion += e.completion
      t.total += e.total
    } else {
      t.unknownUsage += 1
    }
    if (e.credits != null) {
      t.credits += e.credits
      t.creditsKnown += 1
    }
    if (e.failed) t.errors += 1
    if (e.at > t.last) t.last = e.at
  }
  if (mixed.value) {
    t.prompt = 0
    t.completion = 0
    t.total = 0
    t.credits = 0
    t.creditsKnown = 0
  }
  return t
})

const accountRows = computed<UsageRow[]>(() => byAccount(filtered.value))
const modelRows = computed<UsageRow[]>(() => byModel(filtered.value))
const dayRows = computed<UsageRow[]>(() => byDay(filtered.value))
const detail = computed(() => filtered.value.slice(0, 120))

const maxDay = computed(() => Math.max(1, ...dayRows.value.map((d) => d.total)))

function rowsOf(): UsageRow[] {
  if (tab.value === 'account') return accountRows.value
  if (tab.value === 'model') return modelRows.value
  return dayRows.value
}

async function removeOne(e: UsageEntry) {
  if (!e.rowId) {
    errorMsg.value = '这条老记录缺少行编号，请点刷新后再试'
    return
  }
  try {
    await deleteUsageRow(e.rowId)
    await load()
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err)
  }
}

async function wipe() {
  if (!window.confirm('清空全部本机用量记录？会同时清空本机账本和原生网关外部调用流水（不影响凭据和签到记录）。')) return
  errorMsg.value = ''
  try {
    await Promise.all([clearUsage(), clearGatewayUsageLog()])
    await load()
    infoMsg.value = list.value.length ? '本机账本已清空，但原生网关流水还有残留（可点上方刷新重试）' : '已清空本机账本与原生网关流水'
  } catch (err) {
    await load()
    errorMsg.value = '部分记录未能清空：' + (err instanceof Error ? err.message : String(err))
  }
}

onMounted(load)
</script>

<template>
  <div class="page">
    <header class="head">
      <div>
        <h1>用量与扣费</h1>
        <p class="sub">本机账本 · 最近 1500 条 · 按账号 / 模型 / 天摊开</p>
      </div>
      <button class="refresh" :disabled="loading" @click="load">{{ loading ? '…' : '刷新' }}</button>
    </header>

    <p v-if="errorMsg" class="alert err">{{ errorMsg }}</p>
    <p v-if="infoMsg" class="alert info">{{ infoMsg }}</p>

    <div class="stats">
      <div class="stat">
        <span class="k">调用</span>
        <span class="v">{{ totals.calls }}</span>
        <span class="s">失败 {{ totals.errors }}</span>
      </div>
      <div class="stat">
        <span class="k">输入 tokens</span>
        <span class="v">{{ mixed || (totals.knownUsage === 0 && totals.unknownUsage > 0) ? '—' : fmt(totals.prompt) }}</span>
        <span class="s">{{ mixed ? '暂停合计' : (totals.knownUsage === 0 && totals.unknownUsage > 0 ? `全部 ${totals.unknownUsage} 条未上报` : `出 ${fmt(totals.completion)}`) }}</span>
      </div>
      <div class="stat">
        <span class="k">合计 tokens</span>
        <span class="v">{{ mixed || (totals.knownUsage === 0 && totals.unknownUsage > 0) ? '—' : fmt(totals.total) }}</span>
        <span class="s">{{ mixed ? '暂停合计' : (totals.unknownUsage ? `缺 ${totals.unknownUsage} 条未上报` : (totals.last ? fmtTime(totals.last) : '—')) }}</span>
      </div>
      <div class="stat">
        <span class="k">扣积分</span>
        <span class="v credit">{{ mixed ? '—' : totals.creditsKnown ? fmtCredit(totals.credits) : '—' }}</span>
        <span class="s">{{ mixed ? '暂停合计' : `${totals.creditsKnown} 次上报` }}</span>
      </div>
    </div>

    <div class="seg src">
      <button :class="{ on: srcFilter === 'all' }" @click="srcFilter = 'all'">全部</button>
      <button :class="{ on: srcFilter === 'chat' }" @click="srcFilter = 'chat'">App 对话</button>
      <button :class="{ on: srcFilter === 'gateway' }" @click="srcFilter = 'gateway'">外部调用</button>
      <button :class="{ on: srcFilter === 'ofm' }" @click="srcFilter = 'ofm'">免费通道</button>
    </div>

    <div class="tabs">
      <button :class="{ on: tab === 'account' }" @click="tab = 'account'">按账号</button>
      <button :class="{ on: tab === 'model' }" @click="tab = 'model'">按模型</button>
      <button :class="{ on: tab === 'day' }" @click="tab = 'day'">按天</button>
      <button :class="{ on: tab === 'detail' }" @click="tab = 'detail'">逐条</button>
    </div>

    <p v-if="mixed" class="alert info">
      存在无统一编号的跨来源记录或冲突回执。以下只列明细，请按来源核对，不在这里算总数。
    </p>

    <section v-if="tab !== 'detail' && !mixed">
      <div v-if="tab === 'day'" class="chart">
        <div v-for="d in dayRows.slice(0, 14).slice().reverse()" :key="d.key" class="col">
          <div class="bar-wrap">
            <div class="bar" :style="{ height: `${Math.max(3, Math.round((d.total / maxDay) * 100))}%` }"></div>
          </div>
          <span class="lbl">{{ d.key.slice(5) }}</span>
        </div>
      </div>

      <p v-if="rowsOf().length === 0" class="tip">没有记录。App 内对话和外部客户端调用都会自动记进来。</p>

      <ul v-else class="rows">
        <li v-for="row in rowsOf()" :key="row.key">
          <div class="r-top">
            <span class="r-name">{{ row.label }}</span>
            <span class="r-credit" :class="{ none: row.creditsKnown === 0 }">
              {{ row.creditsKnown ? `${fmtCredit(row.credits)} 分` : '—' }}
            </span>
          </div>
          <div v-if="tab !== 'model'" class="r-sub">
            <span>{{ row.sub ? providerName(row.sub) : '全部渠道' }}</span>
            <span v-if="row.models.length">
              {{ row.models.slice(0, 3).join(' · ') }}{{ row.models.length > 3 ? ' …' : '' }}
            </span>
          </div>
          <div class="r-nums">
            <span>{{ row.calls }} 次</span>
            <template v-if="row.usageKnown === 0 && row.unknownUsage > 0">
              <span class="chip">未上报用量</span>
            </template>
            <template v-else>
              <span>入 {{ fmt(row.prompt) }}</span>
              <span>出 {{ fmt(row.completion) }}</span>
              <span>共 {{ fmt(row.total) }}</span>
              <span v-if="row.unknownUsage" class="chip">缺 {{ row.unknownUsage }} 条</span>
            </template>
            <span v-if="row.errors" class="err">{{ row.errors }} 失败</span>
            <span class="when">{{ row.last ? fmtTime(row.last) : '' }}</span>
          </div>
        </li>
      </ul>
    </section>

    <section v-else-if="tab === 'detail' || mixed">
      <p v-if="detail.length === 0" class="tip">暂无明细。</p>
      <ul v-else class="rows">
        <li v-for="(e, idx) in detail" :key="e.rowId || `${e.at}-${e.model}-${idx}`">
          <div class="r-top">
            <span class="r-name">{{ e.model }}</span>
            <span class="r-credit" :class="{ none: e.credits == null || (e.source === 'gateway' && e.creditUnit !== 'credit') }">
              {{ e.credits == null || (e.source === 'gateway' && e.creditUnit !== 'credit') ? '—' : `${fmtCredit(e.credits)} 分` }}
            </span>
          </div>
          <div class="r-sub">
            <span>{{ providerName(e.provider) }}</span>
            <span class="chip">{{ SOURCE_LABEL[e.source] }}</span>
            <span v-if="e.account || e.accountId">{{ e.account || e.accountId }}</span>
            <span v-if="e.failed" class="err">失败</span>
            <span v-if="e.source === 'gateway'" class="chip">
              {{ e.creditUnit === 'credit' && e.requestId ? '积分回执（需绑定账号核对）' : '仅统计用量，未据此扣分' }}
            </span>
            <span class="chip">{{
              e.conflict ? '回执冲突' : e.requestId ? `ID …${e.requestId.slice(-8)}` : '无请求 ID'
            }}</span>
            <span class="when">{{ fmtTime(e.at) }}</span>
          </div>
          <div class="r-nums">
            <template v-if="e.usageKnown !== false">
              <span>入 {{ fmt(e.prompt) }}</span>
              <span>出 {{ fmt(e.completion) }}</span>
              <span>共 {{ fmt(e.total) }}</span>
            </template>
            <span v-else class="chip" title="上游这次没有返回 usage，不能当成 0 消耗">未返回用量</span>
            <!-- 只有真实存在于本机账本的行才给删除按钮；原生合并行不支持单删（原生只提供整体清空） -->
            <button v-if="e.rowId && localRowIds.has(e.rowId)" class="del" @click="removeOne(e)">删</button>
          </div>
        </li>
      </ul>
    </section>

    <button v-if="list.length" class="wipe" @click="wipe">清空本机用量账本</button>
    <p class="foot">
      积分列只记上游明确回的 credits / cost 字段；上游没回就显示「—」，不当 0，也不跟 token 换算。
    </p>
  </div>
</template>

<style scoped>
.page {
  padding: 0 16px calc(20px + env(safe-area-inset-bottom));
  color: var(--text);
}
.head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 8px 2px 12px;
}
.head h1 {
  font-size: 20px;
  font-weight: 700;
}
.sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--muted);
}
.refresh {
  margin-left: auto;
  padding: 7px 13px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--card);
  color: var(--text);
  font-size: 12.5px;
}
.alert {
  margin: 0 0 10px;
  padding: 9px 11px;
  border-radius: 10px;
  font-size: 12.5px;
  line-height: 1.5;
}
.alert.err {
  background: rgba(220, 70, 70, 0.12);
  border: 1px solid rgba(220, 70, 70, 0.35);
  color: #ff9d9d;
}
.alert.info {
  background: rgba(90, 140, 255, 0.1);
  border: 1px solid rgba(90, 140, 255, 0.3);
  color: #9fb6ff;
}
.stats {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin-bottom: 12px;
}
.stat {
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--card);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.stat .k {
  font-size: 11px;
  color: var(--muted);
}
.stat .v {
  font-size: 19px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.stat .v.credit {
  color: #ffcf6b;
}
.stat .s {
  font-size: 10.5px;
  color: var(--muted);
}
.seg {
  display: flex;
  gap: 6px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}
.seg button {
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--muted);
  font-size: 12px;
}
.seg button.on {
  background: rgba(110, 150, 255, 0.16);
  border-color: rgba(110, 150, 255, 0.4);
  color: #cfe0ff;
}
.tabs {
  display: flex;
  gap: 4px;
  padding: 3px;
  border-radius: 11px;
  background: var(--tile-soft);
  margin-bottom: 12px;
}
.tabs button {
  flex: 1;
  padding: 7px 0;
  border-radius: 9px;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 12.5px;
}
.tabs button.on {
  background: var(--card);
  color: var(--text);
  font-weight: 600;
}
.rows {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.rows li {
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--card);
}
.r-top {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.r-name {
  font-size: 13.5px;
  font-weight: 650;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.r-credit {
  margin-left: auto;
  font-size: 13px;
  font-weight: 700;
  color: #ffcf6b;
  font-variant-numeric: tabular-nums;
}
.r-credit.none {
  color: var(--muted);
  font-weight: 500;
}
.r-sub {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 3px;
  font-size: 11px;
  color: var(--muted);
}
.chip {
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid var(--line);
}
.r-nums {
  display: flex;
  gap: 9px;
  flex-wrap: wrap;
  margin-top: 6px;
  font-size: 11.5px;
  color: #b9c6dd;
  font-variant-numeric: tabular-nums;
}
.r-nums .when {
  margin-left: auto;
  color: var(--muted);
}
.err {
  color: #ff9d9d;
}
.del {
  border: 0;
  background: transparent;
  color: #ff9d9d;
  font-size: 11.5px;
  padding: 0;
}
.chart {
  display: flex;
  align-items: flex-end;
  gap: 4px;
  height: 92px;
  padding: 8px 10px;
  margin-bottom: 12px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--card);
}
.col {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  height: 100%;
}
.bar-wrap {
  flex: 1;
  width: 100%;
  display: flex;
  align-items: flex-end;
}
.bar {
  width: 100%;
  border-radius: 3px 3px 0 0;
  background: linear-gradient(180deg, #6ea0ff, #3b6fd4);
}
.lbl {
  margin-top: 3px;
  font-size: 9px;
  color: var(--muted);
}
.tip {
  padding: 14px 12px;
  border-radius: 12px;
  border: 1px dashed var(--line);
  font-size: 12.5px;
  color: var(--muted);
  line-height: 1.6;
}
.wipe {
  margin-top: 14px;
  width: 100%;
  padding: 10px;
  border-radius: 11px;
  border: 1px solid rgba(220, 70, 70, 0.35);
  background: rgba(220, 70, 70, 0.1);
  color: #ff9d9d;
  font-size: 12.5px;
}
.foot {
  margin: 12px 2px 0;
  font-size: 11px;
  color: var(--muted);
  line-height: 1.6;
}
</style>
