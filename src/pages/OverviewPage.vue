<script setup lang="ts">
/**
 * 总览：一次 `provider.status` 拉全部渠道汇总（不用逐渠道打 35 个请求）。
 */
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ApiError, isNoConfigError } from '@/api/client'
import { providerStatuses } from '@/api/hub'
import { PROVIDERS } from '@/api/providers'
import { loadVault, pendingCount } from '@/api/vault'
import type { ProviderStatus } from '@/api/types'

const router = useRouter()

const loading = ref(false)
const errorMsg = ref('')
const statuses = ref<Record<string, ProviderStatus>>({})
const updatedAt = ref('')

const rows = computed(() =>
  PROVIDERS.map((p) => ({
    provider: p,
    status: statuses.value[p.id],
  })).sort((a, b) => {
    const at = a.status?.accounts.total ?? 0
    const bt = b.status?.accounts.total ?? 0
    if (at !== bt) return bt - at
    return 0
  }),
)

const totals = computed(() => {
  let accounts = 0
  let enabled = 0
  let channels = 0
  for (const p of PROVIDERS) {
    const s = statuses.value[p.id]
    if (!s) continue
    accounts += s.accounts.total
    enabled += s.accounts.enabled
    if (s.accounts.total > 0) channels += 1
  }
  return { accounts, enabled, channels }
})

const showAll = ref(false)

/** 手机保险箱里还有多少条没推到 Hub —— 有货就在总览顶部挂一条。 */
const pending = ref(0)

const usedChannels = computed(() => rows.value.filter((r) => (r.status?.accounts.total ?? 0) > 0))

/** 默认只列「有账号」和「已关闭」的渠道，35 个全铺出来太吵。 */
const visibleRows = computed(() =>
  showAll.value
    ? rows.value
    : rows.value.filter((r) => (r.status?.accounts.total ?? 0) > 0 || r.status?.closed),
)

const hiddenCount = computed(() => rows.value.length - visibleRows.value.length)

function describe(e: unknown): string {
  return e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e)
}

async function load() {
  loading.value = true
  errorMsg.value = ''
  try {
    statuses.value = await providerStatuses(PROVIDERS.map((p) => p.id))
    updatedAt.value = new Date().toLocaleTimeString()
  } catch (e) {
    errorMsg.value = isNoConfigError(e) ? '' : describe(e)
  } finally {
    loading.value = false
  }
}

function openAccounts(providerId: string) {
  void router.push({ path: '/accounts', query: { provider: providerId } })
}

onMounted(async () => {
  await loadVault()
  pending.value = pendingCount()
  await load()
})
</script>

<template>
  <div class="page">
    <header class="head">
      <div>
        <h1>总览</h1>
        <p class="sub">
          {{ totals.channels }} 个渠道有账号<template v-if="updatedAt"> · {{ updatedAt }}</template>
        </p>
      </div>
      <button class="refresh" :disabled="loading" @click="load">{{ loading ? '刷新中' : '刷新' }}</button>
    </header>

    <p v-if="errorMsg" class="alert err">{{ errorMsg }}</p>

    <button v-if="pending > 0" class="vault-banner" @click="router.push('/accounts')">
      <span class="vb-dot"></span>
      <span class="vb-txt">手机保险箱里有 {{ pending }} 条账号还没推到 Hub</span>
      <span class="vb-go">去推送 ›</span>
    </button>

    <div class="stats">
      <div class="stat">
        <span class="k">账号总数</span>
        <span class="v">{{ totals.accounts }}</span>
      </div>
      <div class="stat">
        <span class="k">启用中</span>
        <span class="v">{{ totals.enabled }}</span>
      </div>
      <div class="stat">
        <span class="k">停用</span>
        <span class="v">{{ totals.accounts - totals.enabled }}</span>
      </div>
    </div>

    <section class="quick">
      <button @click="router.push('/accounts/add')">＋ 添加账号</button>
      <button @click="router.push('/checkin')">一键领取</button>
      <button @click="router.push('/usage')">用量</button>
      <button @click="router.push('/backup')">备份</button>
    </section>

    <div class="section-row">
      <h2 class="section-title">渠道</h2>
      <button class="toggle-all" @click="showAll = !showAll">
        {{ showAll ? '只看有账号的' : hiddenCount > 0 ? `显示全部 ${rows.length} 个` : '全部渠道' }}
      </button>
    </div>

    <ul class="list">
      <li v-for="row in visibleRows" :key="row.provider.id" class="item" @click="openAccounts(row.provider.id)">
        <div class="left">
          <span class="name">{{ row.provider.name }}</span>
          <span class="meta">
            <template v-if="row.status">
              {{ row.status.accounts.total }} 个账号 · {{ row.status.accounts.enabled }} 启用
            </template>
            <template v-else>—</template>
          </span>
        </div>
        <div class="right">
          <span v-if="row.status?.closed" class="pill closed">已关闭</span>
          <span v-else-if="(row.status?.accounts.total ?? 0) === 0" class="pill idle">空</span>
          <span v-else class="pill ok">就绪</span>
          <span class="chev">›</span>
        </div>
      </li>
    </ul>

    <p v-if="!loading && usedChannels.length === 0" class="empty">
      还没有任何账号。先在「账号」里添加一个渠道，或者去「设置」确认连接。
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
  padding: 18px 0 10px;
}
.head h1 {
  margin: 0;
  font-size: 20px;
}
.sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--muted);
}
.refresh {
  margin-left: auto;
  padding: 7px 12px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--text);
  font-size: 12px;
}
.alert {
  margin: 6px 0 10px;
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 13px;
}
.alert.err {
  background: rgba(229, 72, 77, 0.12);
  border: 1px solid rgba(229, 72, 77, 0.4);
  color: var(--danger-ink);
}
.vault-banner {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 10px;
  padding: 11px 12px;
  border-radius: 12px;
  border: 1px solid rgba(240, 180, 41, 0.4);
  background: rgba(240, 180, 41, 0.1);
  color: var(--text);
  font-size: 12px;
  text-align: left;
}
.vb-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #f0b429;
  flex: none;
}
.vb-txt {
  line-height: 1.45;
}
.vb-go {
  margin-left: auto;
  color: var(--accent-ink);
  white-space: nowrap;
}
.stats {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
}
.stat {
  flex: 1;
  padding: 12px;
  border-radius: 13px;
  border: 1px solid var(--line);
  background: var(--card);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.k {
  font-size: 11px;
  color: var(--muted);
}
.v {
  font-size: 20px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.quick {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 8px;
  margin-bottom: 16px;
}
.quick button {
  padding: 11px 4px;
  border-radius: 11px;
  border: 1px solid var(--line);
  background: var(--card);
  color: var(--text);
  font-size: 12px;
}
.section-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 6px 0 8px;
}
.section-row .section-title {
  margin: 0;
}
.toggle-all {
  margin-left: auto;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--muted);
  font-size: 11px;
}
.section-title {
  font-size: 13px;
  color: var(--muted);
  font-weight: 500;
  margin: 6px 0 8px;
}
.list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 13px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--card);
}
.left {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.name {
  font-size: 13.5px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.meta {
  font-size: 11.5px;
  color: var(--muted);
}
.right {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
}
.pill {
  padding: 2px 8px;
  border-radius: 7px;
  font-size: 11px;
  white-space: nowrap;
}
.pill.ok {
  background: rgba(56, 193, 114, 0.14);
  color: var(--ok-ink);
}
.pill.idle {
  background: var(--track-off);
  color: var(--muted);
}
.pill.closed {
  background: rgba(229, 72, 77, 0.14);
  color: var(--danger-ink);
}
.chev {
  color: var(--muted);
  font-size: 15px;
}
.empty {
  margin: 18px 2px 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--muted);
}
</style>
