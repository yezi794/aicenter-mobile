<script setup lang="ts">
/**
 * 登录方式总览：35 家各自怎么登、手机上能做哪一步。
 *
 * 这页**不需要连 Hub**：它是说明书，也是「这家为什么在手机上打不开」的答案来源。
 * 数据全部来自 `api/login-methods.ts` 的静态矩阵（与添加页共用同一份口径）。
 */
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { PROVIDERS } from '@/api/providers'
import { CLASS_PHONE, CLASS_SHORT, LOGIN_METHODS, type LoginClass } from '@/api/login-methods'
import { captureConfig, providerSite } from '@/api/login-capture'

const router = useRouter()

type Filter = 'all' | LoginClass
const filter = ref<Filter>('all')
const openId = ref('')

const rows = computed(() =>
  PROVIDERS.map((p) => ({
    provider: p,
    method: LOGIN_METHODS[p.id],
    exact: captureConfig(p.id) !== null,
    site: providerSite(p.id),
  })).filter((r) => r.method),
)

const filtered = computed(() =>
  filter.value === 'all' ? rows.value : rows.value.filter((r) => r.method?.cls === filter.value),
)

/** 类别顺序：手机能独立完成的排前面。 */
const ORDER: LoginClass[] = [
  'paste',
  'cookie',
  'sms',
  'device',
  'poll',
  'loopback',
  'local-page',
  'local-import',
]

const chips = computed(() => {
  const used = new Set(rows.value.map((r) => r.method!.cls))
  return ORDER.filter((c) => used.has(c)).map((c) => ({
    cls: c,
    label: CLASS_SHORT[c],
    count: rows.value.filter((r) => r.method!.cls === c).length,
  }))
})

function toggle(id: string) {
  openId.value = openId.value === id ? '' : id
}

function goAdd(id: string) {
  void router.push({ path: '/accounts/add', query: { provider: id } })
}
</script>

<template>
  <div class="page">
    <header class="head">
      <button class="icon" @click="router.back()">‹</button>
      <div>
        <h1>登录方式总览</h1>
        <p class="sub">35 个渠道各自怎么登 · 手机上能做哪一步</p>
      </div>
    </header>

    <div class="filters">
      <button class="chip" :class="{ on: filter === 'all' }" @click="filter = 'all'">
        全部 {{ rows.length }}
      </button>
      <button
        v-for="c in chips"
        :key="c.cls"
        class="chip"
        :class="{ on: filter === c.cls }"
        @click="filter = c.cls"
      >
        {{ c.label }} {{ c.count }}
      </button>
    </div>

    <ul class="list">
      <li v-for="r in filtered" :key="r.provider.id" class="row" :class="{ open: openId === r.provider.id }">
        <button class="rowhead" @click="toggle(r.provider.id)">
          <span class="name">{{ r.provider.name }}</span>
          <span class="tag" :class="r.method!.cls">{{ CLASS_SHORT[r.method!.cls] }}</span>
          <span class="caret">{{ openId === r.provider.id ? '⌃' : '⌄' }}</span>
        </button>
        <div v-if="openId === r.provider.id" class="body">
          <p class="how">{{ r.method!.how }}</p>
          <p class="phone">{{ CLASS_PHONE[r.method!.cls] }}</p>
          <p v-if="r.exact" class="pc ok">本机已预置直达登录页：点「应用内登录」登完自动抓 Cookie，不靠电脑。</p>
          <p v-else-if="r.site" class="pc">本机可从官网登录抓 Cookie；上游那套换 token 的流程还没在本机适配。</p>
          <p v-else class="pc">本机没有这家公开登录页：在添加页粘一个登录网址，也能自动抓 Cookie。</p>
          <div class="ops">
            <button class="mini" @click="goAdd(r.provider.id)">去添加</button>
            <button v-if="r.exact || r.site" class="mini" @click="goAdd(r.provider.id)">应用内登录</button>
          </div>
        </div>
      </li>
    </ul>

    <p class="foot">
      本机版把主流渠道的网页登录都做成了「直达登录页 + 登完自动抓 Cookie」：14 家预置入口，
      没有预置的在添加页粘一个网址同样能抓。凭据只落本机 KeyStore 保险箱，不上传任何服务器。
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
  padding: 16px 0 10px;
}
.icon {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--text);
  font-size: 19px;
  line-height: 1;
}
.head h1 {
  margin: 0;
  font-size: 19px;
}
.sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--muted);
}
.filters {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}
.chip {
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--muted);
  font-size: 12px;
}
.chip.on {
  border-color: var(--accent);
  color: var(--accent);
  background: rgba(64, 128, 255, 0.08);
}
.list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.row {
  border: 1px solid var(--line);
  border-radius: 12px;
  margin-bottom: 8px;
  overflow: hidden;
}
.row.open {
  border-color: var(--accent);
}
.rowhead {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px;
  background: transparent;
  color: var(--text);
  font-size: 14px;
  text-align: left;
}
.name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tag {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--line);
  color: var(--muted);
  white-space: nowrap;
}
.tag.paste,
.tag.cookie,
.tag.sms,
.tag.device {
  border-color: rgba(52, 168, 83, 0.45);
  color: #34a853;
}
.tag.loopback,
.tag.local-page,
.tag.local-import {
  border-color: rgba(240, 180, 41, 0.5);
  color: #b07c11;
}
.caret {
  color: var(--muted);
  font-size: 12px;
}
.body {
  padding: 0 12px 12px;
}
.how {
  margin: 0 0 6px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text);
}
.phone {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--muted);
}
.pc {
  margin: 6px 0 0;
  font-size: 11.5px;
  color: #b07c11;
}
.ops {
  margin-top: 8px;
}
.mini {
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--text);
  font-size: 12px;
}
.foot {
  margin: 14px 0 0;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--muted);
}
</style>
