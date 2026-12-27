<script setup lang="ts">
import { computed, ref, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Browser } from '@capacitor/browser'
import { plugins, pluginFor } from '@/api/account-plugins/catalog'
import { profiles, nativeKeys, send } from '@/api/account-plugins/runtime'
import { Notice, type Account } from '@/api/account-plugins/store'
import { workspace, supported } from '@/api/account-plugins/spaces'
import { hydrateProviderFlags, storedEnabled } from '@/api/ac/provider-flags'
import { inAppEntry } from '@/api/login-capture'
import { loadVault, vaultFor } from '@/api/vault'
import { setBackInterceptor } from '@/back'
import BrandIcon from '@/components/BrandIcon.vue'

const router = useRouter(),
  route = useRoute()
const selected = computed(() => pluginFor(String(route.query.provider ?? '')))
const rows = ref<Account[]>([]),
  keyword = ref(''),
  tab = ref('全部')
const tabs = ['全部', '已建档', '独立网页', '模型 API']
const spaces = ref(false),
  ready = ref(false),
  busy = ref(false),
  info = ref(''),
  problem = ref(''),
  legacyError = ref(false)
const alias = ref(''),
  model = ref(''),
  key = ref(''),
  draft = ref(''),
  answer = ref('')
const editing = ref<Account>(),
  sending = ref<Account>(),
  panel = ref<'edit' | 'send' | 'list'>('list')
const active = computed(() => !!selected.value && ready.value && storedEnabled(selected.value.id))
const hasInapp = computed(() => !!(selected.value && inAppEntry(selected.value.id)))
const count = (id: string) => rows.value.filter((a) => a.provider === id).length
const matches = computed(() =>
  plugins.filter((p) => {
    const q = keyword.value.trim().toLowerCase()
    return (
      [
        p.name,
        p.id,
        p.site.host,
        p.api?.label ?? '',
        ...rows.value.filter((a) => a.provider === p.id).map((a) => a.alias),
      ].some((s) => s.toLowerCase().includes(q)) &&
      (tab.value === '全部' ||
        (tab.value === '已建档' && count(p.id) > 0) ||
        (tab.value === '独立网页' && p.workspace) ||
        (tab.value === '模型 API' && p.api))
    )
  }),
)
const accounts = computed(() => rows.value.filter((a) => a.provider === selected.value?.id))
const oldCount = computed(() => (selected.value ? vaultFor(selected.value.id).length : 0))
const top = ref<HTMLElement>()
function scrollTop() {
  void nextTick(() => top.value?.scrollIntoView({ block: 'start' }))
}
function reset() {
  panel.value = 'list'
  editing.value = undefined
  sending.value = undefined
  alias.value = model.value = key.value = draft.value = answer.value = info.value = ''
}
let epoch = 0
watch(selected, () => {
  epoch++
  reset()
  scrollTop()
})
function choose(provider?: string) {
  void router.replace({ path: '/account-plugins', query: provider ? { provider } : {} })
}
function back() {
  if (panel.value !== 'list') {
    epoch++
    reset()
    scrollTop()
  } else if (selected.value) choose()
  else void router.push('/accounts')
}
const unregister = setBackInterceptor(() => {
  if (!selected.value) return false
  back()
  return true
})
onBeforeUnmount(() => {
  unregister()
  epoch++
  reset()
})
onMounted(async () => {
  try {
    await hydrateProviderFlags()
    rows.value = await profiles.list()
    spaces.value = await supported()
    ready.value = true
  } catch (e) {
    problem.value = e instanceof Notice ? e.message : '读取失败，未修改原数据。'
  }
  try {
    await loadVault()
  } catch {
    legacyError.value = true
  }
})
async function run(fn: (current: () => boolean) => Promise<void>) {
  if (busy.value) return
  const n = epoch
  busy.value = true
  info.value = ''
  try {
    await fn(() => n === epoch)
  } catch (e) {
    if (n === epoch) info.value = e instanceof Notice ? e.message : '操作未完成。请检查本机存储、浏览器或原生插件。'
  } finally {
    busy.value = false
  }
}
function external(mode: 'site' | 'docs' | 'help' = 'site') {
  const p = selected.value
  if (!p || !active.value || !p.canOpen) return
  const url = mode === 'docs' ? p.api?.docs : mode === 'help' ? p.help?.[0] : p.site.url
  if (!url) return
  void run(async (current) => {
    await Browser.open({ url })
    if (current()) info.value = '已请求打开浏览器，未验证登录状态。'
  })
}
function edit(a?: Account) {
  reset()
  editing.value = a
  alias.value = a?.alias ?? ''
  model.value = a?.model ?? ''
  panel.value = 'edit'
  scrollTop()
}
function save() {
  const p = selected.value
  if (!p || !ready.value || busy.value) return
  if (key.value && editing.value?.hasKey && !confirm('确认替换这个账号的 API Key？')) return
  const secret = key.value.trim()
  key.value = ''
  void run(async (current) => {
    rows.value = await profiles.save(p.id, alias.value.trim(), model.value.trim(), secret, editing.value)
    if (current()) {
      reset()
      info.value = '已保存本机配置，尚未验证授权。'
    }
  })
}
function change(a: Account, action: 'remove' | 'forget' | 'toggle' | 'clear' | 'open') {
  if (
    action === 'remove' &&
    !confirm('删除「' + a.alias + '」的插件档案、独立网页数据和本机插件密钥？原账号池、浏览器和用量记录保留。')
  )
    return
  if (action === 'forget' && !confirm('清除此账号的本机 API Key？如需撤销，请另到官方平台操作。')) return
  if (action === 'clear' && !confirm('清除这个独立网页的本机数据？API Key 保留。')) return
  void run(async (current) => {
    if (action === 'open' || action === 'clear') {
      await workspace(a, action)
      if (current() && action === 'clear') info.value = '已提交本机网页清理。'
      return
    }
    if (action === 'remove' && pluginFor(a.provider)?.workspace) await workspace(a, 'clear')
    rows.value = await profiles.change(a, action)
    if (current()) info.value = '已更新本机档案。'
  })
}
function compose(a: Account) {
  reset()
  sending.value = a
  panel.value = 'send'
  scrollTop()
}
function ask() {
  const a = sending.value,
    p = selected.value
  if (!a || !active.value || !p?.api || p.id !== a.provider || !draft.value.trim()) return
  if (
    !confirm(
      '将当前消息发送到 ' + new URL(p.api.base).hostname + ' 的 ' + a.model + '。上游可能保存消息并收费，继续？',
    )
  )
    return
  answer.value = ''
  void run(async (current) => {
    const r = await send(a, draft.value)
    if (current() && sending.value?.id === a.id) {
      answer.value = r.answer
      info.value = r.notice
    }
  })
}
</script>

<template>
  <div ref="top" class="sh-page plug">
    <header class="line">
      <button class="sh-btn ghost" @click="back">‹ 返回</button>
      <BrandIcon v-if="selected" :name="selected.name" :id="selected.id" :size="32" />
      <h1 class="sh-title">{{ selected?.name ?? '账号插件' }}</h1>
    </header>
    <p v-if="problem" role="alert">{{ problem }}</p>
    <template v-if="!selected">
      <section class="hero">
        <small>本机账号管理</small>
        <h2>{{ plugins.length }} 个渠道 · {{ rows.length }} 个档案</h2>
        <p>同一渠道可以建多个档案。网页会话、模型 API 和原账号池分别管理。</p>
      </section>
      <input v-model="keyword" type="search" class="sh-input" placeholder="搜索渠道、域名或账号别名" />
      <div class="line filters">
        <button v-for="t in tabs" :key="t" class="sh-btn" :class="{ primary: t === tab }" @click="tab = t">
          {{ t }}
        </button>
      </div>
      <div class="sh-card directory">
        <button v-for="p in matches" :key="p.id" class="item" :data-id="p.id" @click="choose(p.id)">
          <BrandIcon :id="p.id" :name="p.name" :size="36" />
          <span class="grow"
            ><strong>{{ p.name }}</strong
            ><small
              >{{ p.canOpen ? p.site.kind : '待核实' }}{{ p.workspace ? ' · 独立网页' : ''
              }}{{ p.api ? ' · API' : '' }}</small
            ></span
          >
          <b v-if="count(p.id)">{{ count(p.id) }} 个</b><span>›</span>
        </button>
        <p v-if="!matches.length">没有找到匹配的渠道。</p>
      </div>
    </template>
    <template v-else>
      <p v-if="!active && ready">此渠道已停用。可在原账号池开启。</p>
      <p v-if="busy" role="status">处理中，请稍候…</p>
      <p v-if="info" role="status" class="message">{{ info }}</p>
      <template v-if="panel === 'list'">
        <section class="sh-card">
          <small>{{ selected.site.kind }}</small>
          <h2>{{ selected.site.host }}</h2>
          <p>{{ selected.site.guide }}</p>
          <p v-if="selected.csvGuide" class="csv-guide">官方授权指引：{{ selected.csvGuide }}</p>
          <button v-if="selected.canOpen" class="sh-btn primary" :disabled="!active || busy" @click="external()">
            用系统浏览器打开
          </button>
          <p v-else>独立国际账号体系尚未确认，暂不跳转。</p>
          <button v-if="selected.help" class="sh-btn" :disabled="!active || busy" @click="external('help')">
            {{ selected.help[1] }}
          </button>
          <small v-if="selected.canOpen">浏览器使用自己的会话。返回应用不会自动导入账号。</small>
        </section>
        <section class="sh-card">
          <div class="line">
            <h2 class="grow">本机档案 · {{ accounts.length }}</h2>
            <button class="sh-btn" :disabled="!active || busy" @click="edit()">＋ 新建档案</button>
          </div>
          <p v-if="selected.workspace">
            {{
              spaces
                ? '每个档案使用独立网页。仅允许同域主页面，第三方授权请用系统浏览器。'
                : '当前环境不支持独立网页，系统浏览器可能共享登录状态。'
            }}
          </p>
          <p v-else>可按账号建立别名。网站授权请按官方指引完成。</p>
          <div v-for="a in accounts" :key="a.id" class="profile">
            <strong>{{ a.alias }}</strong><small
              >{{ a.id.slice(-6) }} · {{ a.enabled ? '启用' : '停用' }} ·
              {{ a.hasKey ? '已配置 API · ' + a.model : '本机档案' }}</small
            >
            <div class="line">
              <button
                v-if="selected.workspace && spaces"
                class="sh-btn primary"
                :disabled="!a.enabled || !active || busy"
                @click="change(a, 'open')"
              >
                独立网页
              </button>
              <button
                v-if="a.hasKey"
                class="sh-btn primary"
                :disabled="!nativeKeys || !a.enabled || !active || busy"
                @click="compose(a)"
              >
                单次对话
              </button>
              <button class="sh-btn" :disabled="busy" @click="edit(a)">编辑</button>
              <button class="sh-btn" :disabled="busy" @click="change(a, 'toggle')">
                {{ a.enabled ? '停用' : '启用' }}
              </button>
              <details>
                <summary>更多</summary>
                <div class="line">
                  <button
                    v-if="selected.workspace && spaces"
                    class="sh-btn"
                    :disabled="busy"
                    @click="change(a, 'clear')"
                  >
                    清网页
                  </button>
                  <button v-if="a.hasKey" class="sh-btn" :disabled="busy" @click="change(a, 'forget')">
                    清密钥
                  </button>
                  <button class="sh-btn danger" :disabled="busy" @click="change(a, 'remove')">删除档案</button>
                </div>
              </details>
            </div>
          </div>
        </section>
        <section class="sh-card">
          <h2>原账号池{{ legacyError ? ' · 读取失败' : ' · ' + oldCount + ' 条' }}</h2>
          <p>
            原有适配器 · {{ selected.checkin ? '支持签到' : '无签到' }} ·
            {{ selected.balance ? '有余额查询' : '无余额查询' }}。具体可用性取决于原账号权限。
          </p>
          <p>应用内官方登录直达该渠道登录页并自动抓取 Cookie 入池；每个账号独立加密保存，登录后可直接使用签到、余额、网关、对话和加密备份。未验证登录成功的不会写入账号池。</p>
          <div class="line">
            <button v-if="hasInapp" class="sh-btn primary" :disabled="!active || busy"
              @click="router.push({ path: '/accounts/add', query: { provider: selected.id, method: 'inapp' } })">
              应用内官方登录（抓 Cookie）
            </button>
            <button class="sh-btn" :disabled="!active || busy"
              @click="router.push({ path: '/accounts/add', query: { provider: selected.id, method: 'official' } })">
              其他官方登录方式
            </button>
          </div>
          <button class="sh-btn" @click="router.push({ path: '/accounts', query: { focus: selected.id } })">
            管理原账号
          </button>
        </section>
      </template>
      <section v-if="selected.api && panel !== 'send'" class="sh-card">
        <small>独立模型服务</small>
        <h2>{{ selected.api.label }}</h2>
        <p>{{ selected.api.hint }}</p>
        <p v-if="selected.csvApiNote">注意事项：{{ selected.csvApiNote }}</p>
        <small>{{ selected.api.base }}</small>
        <button class="sh-btn" :disabled="!active || busy" @click="external('docs')">查看接口文档</button>
      </section>
      <section v-if="panel === 'edit'" class="sh-card">
        <h2>{{ editing ? '编辑' : '新建' }}本机档案</h2>
        <label
          >账号别名<input
            v-model="alias"
            class="sh-input"
            maxlength="40"
            placeholder="例如 工作账号"
            autocomplete="off"
        /></label>
        <template v-if="selected.api">
          <template v-if="nativeKeys">
            <label
              >模型 ID<input
                v-model="model"
                class="sh-input"
                autocapitalize="none"
                autocomplete="off"
                maxlength="180"
                placeholder="配置密钥时必填"
            /></label>
            <label
              >个人 API Key<input
                v-model="key"
                class="sh-input"
                type="password"
                :disabled="busy"
                autocomplete="new-password"
                autocapitalize="none"
                spellcheck="false"
                :placeholder="editing?.hasKey ? '留空保留原密钥' : '可留空，仅建立档案'"
            /></label>
          </template>
          <p v-else>此环境只能管理别名。密钥和模型请在 Android 原生版本配置。</p>
        </template>
        <small>别名和模型名为普通本机数据，请勿填写敏感信息。插件密钥在本机加密，不随原账号池导出。</small>
        <div class="line">
          <button class="sh-btn primary" :disabled="!alias.trim() || busy || !active" @click="save">保存</button
          ><button class="sh-btn" @click="back">取消</button>
        </div>
      </section>
      <section v-if="panel === 'send' && sending && selected.api" class="sh-card">
        <h2>{{ sending.alias }} · {{ sending.model }}</h2>
        <small>{{ selected.api.base }}</small>
        <label
          >只发送本条消息<textarea
            v-model="draft"
            :disabled="busy"
            rows="5"
            class="sh-input"
            maxlength="6000"
            placeholder="请勿包含密钥或敏感资料"
          />
        </label>
        <button class="sh-btn primary" :disabled="busy || !active || !draft.trim()" @click="ask">发送一次</button>
        <p v-if="answer" class="answer">{{ answer }}</p>
        <small>按用量计费的模型可能产生费用。此处不保存对话正文。</small>
      </section>
    </template>
  </div>
</template>

<style scoped>
.plug {
  overflow-wrap: anywhere;
}
.line,
.item {
  display: flex;
  align-items: center;
  gap: 9px;
}
.line {
  flex-wrap: wrap;
  margin: 12px 0;
}
header.line {
  margin-top: 0;
  margin-bottom: 18px;
}
header h1,
.grow {
  flex: 1;
  min-width: 0;
}
h2 {
  font-size: 17px;
  margin: 6px 0;
}
.hero {
  background: linear-gradient(115deg, #113f3c, #187361);
  color: white;
  border-radius: 21px;
  padding: 18px 20px;
  margin: 0 0 16px;
}
.hero h2 {
  font-size: 23px;
  margin: 8px 0;
}
p,
label {
  font-size: 14px;
  line-height: 1.65;
  margin: 10px 0;
}
label {
  display: block;
  font-weight: 600;
}
label .sh-input {
  margin-top: 6px;
  font-weight: 400;
  font-size: 16px;
}
small {
  display: block;
  font-size: 12px;
  line-height: 1.6;
  color: var(--muted);
  margin: 5px 0;
}
.hero small {
  color: #baf4e3;
}
.hero p {
  margin-bottom: 0;
}
.filters {
  gap: 5px;
}
.filters button {
  padding: 9px;
}
.directory {
  padding: 0 13px;
}
.item {
  width: 100%;
  border: none;
  border-bottom: 1px solid var(--line);
  background: transparent;
  color: var(--text);
  text-align: left;
  padding: 13px 0;
  gap: 12px;
  font-size: 15px;
}
.item:last-child {
  border: 0;
}
.item small {
  margin: 3px 0 0;
}
.item b,
.message,
summary {
  font-size: 13px;
  color: var(--accent-ink);
}
.profile {
  border-top: 1px solid var(--line);
  padding-top: 14px;
  margin-top: 14px;
}
summary {
  padding: 10px;
  cursor: pointer;
}
details[open] {
  flex-basis: 100%;
}
.answer {
  white-space: pre-wrap;
  padding: 12px;
  background: var(--bg-2);
  border-radius: 14px;
}
</style>
