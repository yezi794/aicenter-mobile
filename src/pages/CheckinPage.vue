<script setup lang="ts">
/**
 * 签到页（手机优先）：
 * - 有本机适配器的渠道（Trae / Qoder ×2 / MiniMax ×2）：直接用账号池里的 JSON 凭据调接口，积分入积分池（临期优先消费）；
 * - 没有公开签到接口的渠道：给「网页签到」入口，不编造接口；
 * - 顶部：每日签到提醒（手机通知）开关 + 时间。
 */
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { PROVIDERS, providerName, type Provider } from '../api/providers'
import {
  canCheckinLocally,
  checkedInToday,
  loadVault,
  pointsToday,
  balanceSummary,
  providerBalanceTotal,
  refreshBalances,
  runVaultCheckin,
  vaultItems,
  type VaultItem,
} from '../api/vault'
import { isCheckinProvider } from '../api/checkin/adapters'
import { poolOf, poolSummary, providerPoolTotal } from '../api/credits-pool'
import { configureReminder, reminderAvailable, reminderStatus, testReminder } from '../api/reminder'
import { captureConfig } from '../api/login-capture'
import BrandIcon from '../components/BrandIcon.vue'

const router = useRouter()

const busy = ref('')
const runningAll = ref(false)
const toast = ref('')
const expanded = ref('')
const nowTick = ref(Date.now())

/* ---- 本次签到结果（谁领到了多少分，一条不落） ---- */
interface RunLine {
  key: string
  provider: string
  account: string
  status: string
  points: number
  text: string
  /** checkin = 本次签到；balance = 刷新上游余额 */
  kind: 'checkin' | 'balance'
}
const runLines = ref<RunLine[]>([])
const runAt = ref(0)
const runOpen = ref(true)
const runGain = computed(() =>
  runLines.value.filter((l) => l.kind === 'checkin').reduce((n, l) => n + l.points, 0),
)
const runOk = computed(
  () =>
    runLines.value.filter((l) => l.status === 'success' || l.status === 'already' || l.status === 'ok').length,
)
const runTitle = computed(() =>
  runLines.value.some((l) => l.kind === 'balance') ? '本次操作明细' : '本次签到明细',
)
const refreshing = ref(false)
/** 单条账号的「积分明细」展开态 */
const detailId = ref('')

const remOn = ref(false)
const remHour = ref(8)
const remMin = ref(30)
const remNext = ref(0)
const remBusy = ref(false)
const remErr = ref('')

interface Group {
  provider: Provider
  items: VaultItem[]
  supported: boolean
  signable: number
  signedToday: number
  total: number
  pool: number
  todayGain: number
  expiringSoon: number
}

const groups = computed<Group[]>(() => {
  void nowTick.value
  const out: Group[] = []
  for (const p of PROVIDERS) {
    const items = vaultItems.value.filter((x) => x.provider === p.id)
    if (!items.length) continue
    const supported = isCheckinProvider(p.id)
    let expiringSoon = 0
    for (const it of items) expiringSoon += poolSummary(it).expiringSoon
    out.push({
      provider: p,
      items,
      supported,
      signable: items.filter((x) => canCheckinLocally(x) && x.enabled !== false).length,
      signedToday: items.filter((x) => checkedInToday(x)).length,
      total: items.length,
      pool: providerPoolTotal(p.id),
      todayGain: items.reduce((n, x) => n + pointsToday(x), 0),
      expiringSoon,
    })
  }
  return out.sort((a, b) => Number(b.supported) - Number(a.supported) || b.total - a.total)
})

const totals = computed(() => {
  let signed = 0
  let signable = 0
  for (const g of groups.value) {
    signed += g.signedToday
    signable += g.supported ? g.signable : 0
  }
  return { signed, signable }
})

function flash(m: string) {
  toast.value = m
}

/** 把一次签到结果记进「本次明细」，积分按数字记（0 = 上游这次没返回分）。 */
function noteRun(pname: string, item: VaultItem, out: { status: string; message: string; points?: string; addedCredits?: number }) {
  // 统一用入池层回填的实际新增积分数：已签/重复/未入池都是 0，绝不用正则在文案里抠数字
  const gained = Number(out.addedCredits ?? 0)
  runLines.value = [
    ...runLines.value.filter((l) => l.key !== item.id),
    {
      key: item.id,
      provider: pname,
      account: item.nickname,
      status: out.status,
      points: Number.isFinite(gained) && gained > 0 ? gained : 0,
      text: out.message,
      kind: 'checkin',
    },
  ]
  runAt.value = Date.now()
}

function clearRun() {
  runLines.value = []
  runAt.value = 0
}

const statusText = (s: string) =>
  s === 'success'
    ? '领取成功'
    : s === 'already'
      ? '今日已签'
      : s === 'ok'
        ? '读到了'
        : s === 'unknown'
          ? '读不到'
          : '失败'

/* ---- 上游余额合计：积分与 Token 分账，永不相加 ---- */
const sums = computed(() => balanceSummary())

/** Token 额度动辄上亿，按 万/亿 显示。 */
function big(n: number, unit: 'credit' | 'token'): string {
  if (unit === 'token') {
    if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`
    if (n >= 1e4) return `${(n / 1e4).toFixed(2)} 万`
  }
  return n.toLocaleString()
}

/* ---- 上游余额（只读，和本机记账分开） ---- */
function noteBalance(name: string, item: VaultItem, status: string, amount: number | null, message: string) {
  runLines.value = [
    ...runLines.value.filter((l) => l.key !== `bal:${item.id}`),
    {
      key: `bal:${item.id}`,
      provider: name,
      account: item.nickname,
      status,
      points: amount ?? 0,
      text: message,
      kind: 'balance',
    },
  ]
  runAt.value = Date.now()
}

async function refreshBalancesOf(ids?: string[]) {
  if (refreshing.value) return
  refreshing.value = true
  try {
    const r = await refreshBalances(ids)
    for (const line of r.lines) {
      const item = vaultItems.value.find((x) => x.id === line.id)
      if (!item) continue
      noteBalance(providerName(line.provider), item, line.status, line.amount, line.message)
    }
    flash(
      r.lines.length
        ? `刷新上游余额：读到 ${r.ok}/${r.lines.length} 个账号${r.ok < r.lines.length ? '，其余接口没给数（点明细看上游原文）' : ''}${r.skipped ? `；另有 ${r.skipped} 个账号所在渠道没有余额接口，没去读` : ''}`
        : '没有可刷新的账号（能读余额的渠道：Trae / Qoder×2 / MiniMax×2 / Loomy / Raccoon / LobsterAI / DevEco）',
    )
    nowTick.value = Date.now()
  } catch (e) {
    flash(e instanceof Error ? e.message : String(e))
  } finally {
    refreshing.value = false
  }
}

/** 接口里读到的数字字段（给用户和 JetHub 对照用），只取前 6 个。 */
function candList(it: VaultItem): string[] {
  const list = it.balance?.candidates ?? []
  return list.slice(0, 6).map((c) => `${c.k} = ${c.v.toLocaleString()}`)
}

function balanceLabel(it: VaultItem): string {
  const b = it.balance
  if (!b) return '未读取'
  const isToken = (b.unit ?? 'credit') === 'token'
  if (b.status === 'ok') return `${isToken ? 'Token' : '上游'} ${big(b.amount ?? 0, isToken ? 'token' : 'credit')}`
  if (b.status === 'imported') return `备份快照 ${b.amount ?? 0}`
  if (b.status === 'unknown') return '上游未给余额'
  return '读取失败'
}

/** 账号行的副标题：今天得了多少、池里还有多少、最近哪天到期。 */
function accountMeta(it: VaultItem): string {
  const s = poolSummary(it)
  const today = pointsToday(it)
  const bits: string[] = []
  bits.push(today > 0 ? `今日 +${today}` : '今日 +0')
  bits.push(`累计 ${s.total}`)
  if (it.balance?.status === 'ok') {
    const tk = (it.balance.unit ?? 'credit') === 'token'
    bits.push(`${tk ? 'Token' : '上游'} ${big(it.balance.amount ?? 0, tk ? 'token' : 'credit')}`)
  }
  else if (it.balance?.status === 'imported') bits.push(`备份 ${it.balance.amount ?? 0}`)
  if (s.batches.length) {
    const first = s.batches.find((b) => !b.expired)
    if (first) {
      bits.push(Number.isFinite(first.daysLeft) ? `最近 ${first.daysLeft} 天后到期` : '长期有效')
    }
  }
  return bits.join(' · ')
}

function fmtTime(ts?: number): string {
  if (!ts) return ''
  return new Date(ts).toLocaleString(undefined, { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function fmtDay(ts: number): string {
  if (!ts) return '永不过期'
  return new Date(ts).toLocaleDateString(undefined, { month: '2-digit', day: '2-digit' })
}

async function signOne(item: VaultItem) {
  if (!canCheckinLocally(item)) {
    flash('这条凭据不是 JSON，本机接口签不了；点「网页签到」去官网')
    return
  }
  busy.value = item.id
  try {
    const out = await runVaultCheckin(item.id)
    noteRun(providerName(item.provider), item, out)
    flash(`${item.nickname}：${statusText(out.status)}${out.points ? ' ' + out.points : ''} · ${out.message}`)
    nowTick.value = Date.now()
  } catch (e) {
    flash(e instanceof Error ? e.message : String(e))
  } finally {
    busy.value = ''
  }
}

async function signProvider(g: Group) {
  busy.value = `g:${g.provider.id}`
  const list = g.items.filter((x) => canCheckinLocally(x) && x.enabled !== false && !checkedInToday(x))
  if (!list.length) {
    busy.value = ''
    flash(`${g.provider.name}：没有待签账号（今天签过了，或凭据不是 JSON）`)
    return
  }
  const outs: string[] = []
  let ok = 0
  try {
    for (const it of list) {
      busy.value = it.id
      const r = await runVaultCheckin(it.id)
      noteRun(g.provider.name, it, r)
      if (r.status === 'success' || r.status === 'already') ok += 1
      outs.push(`${it.nickname.split('·').pop()?.trim() || it.nickname} ${r.status === 'success' ? `成功${r.points ? r.points : ''}` : r.status === 'already' ? '已签' : '失败'}`)
    }
    flash(`${g.provider.name}：${ok}/${list.length} · ${outs.join('，')}`)
    nowTick.value = Date.now()
  } finally {
    busy.value = ''
  }
}

async function signEverything() {
  if (runningAll.value) return
  runningAll.value = true
  clearRun()
  let ok = 0
  let tried = 0
  try {
    for (const g of groups.value) {
      if (!g.supported) continue
      for (const it of g.items) {
        if (!canCheckinLocally(it) || it.enabled === false || checkedInToday(it)) continue
        busy.value = it.id
        tried += 1
        try {
          const r = await runVaultCheckin(it.id)
          noteRun(g.provider.name, it, r)
          if (r.status === 'success' || r.status === 'already') ok += 1
        } catch (e) {
          noteRun(g.provider.name, it, { status: 'fail', message: e instanceof Error ? e.message : String(e) })
        }
      }
    }
    const gain = runLines.value.reduce((n, l) => n + l.points, 0)
    flash(
      tried
        ? `一键签到完成：成功 ${ok} / 尝试 ${tried}${gain ? ` · 本次实际入池 +${gain} 分` : '（本次无新增入池积分，已签或重复不重复入账）'}`
        : '没有待签的账号（要么今天都签过了，要么还没存 JSON 凭据）',
    )
    nowTick.value = Date.now()
  } finally {
    busy.value = ''
    runningAll.value = false
  }
}

function webCheckin(p: Provider) {
  const url = captureConfig(p.id)?.startUrl ?? ''
  if (url) {
    void router.push({ path: '/accounts/add', query: { provider: p.id } })
  } else {
    flash(`${p.name} 没有登记官网地址，可在「账号 → 粘贴凭据」里补充`)
  }
}

function toggleExpand(id: string) {
  expanded.value = expanded.value === id ? '' : id
}

/* ------------- 每日签到提醒（手机通知） ------------- */
async function loadReminder() {
  try {
    const st = await reminderStatus()
    remOn.value = st.enabled
    remHour.value = st.hour
    remMin.value = st.minute
    remNext.value = st.nextAt
  } catch (e) {
    remErr.value = e instanceof Error ? e.message : String(e)
  }
}

async function saveReminder(on = remOn.value) {
  remBusy.value = true
  remErr.value = ''
  try {
    const st = await configureReminder({ enabled: on, hour: remHour.value, minute: remMin.value })
    remOn.value = st.enabled
    remNext.value = st.nextAt
    flash(st.enabled ? `已开启每日提醒：${String(st.hour).padStart(2, '0')}:${String(st.minute).padStart(2, '0')}` : '已关闭每日提醒')
  } catch (e) {
    remErr.value = e instanceof Error ? e.message : String(e)
  } finally {
    remBusy.value = false
  }
}

async function tryNotify() {
  try {
    await testReminder()
    flash('已发一条测试通知，去通知栏看看')
  } catch (e) {
    remErr.value = e instanceof Error ? e.message : String(e)
  }
}

onMounted(async () => {
  await loadVault()
  await loadReminder()
  setInterval(() => (nowTick.value = Date.now()), 60000)
})
</script>

<template>
  <div class="sh-page">
    <header class="sh-card head">
      <div class="hrow">
        <div>
          <h1 class="sh-title">签到 · 每日领取</h1>
          <p class="sh-sub">已存 {{ vaultItems.length }} 个账号 · 今日已签 {{ totals.signed }} / 可签 {{ totals.signable }}</p>
          <p class="sh-sub up">
            <template v-if="sums.credit.count">
              积分 <b class="gain">{{ big(sums.credit.total, 'credit') }}</b> 分
              <span class="upfrom">（{{ sums.credit.count }} 个号 · {{ fmtTime(sums.credit.latest) }}）</span>
            </template>
            <template v-else>
              积分还没读到 <span class="upfrom">（点「刷新积分」）</span>
            </template>
            <template v-if="sums.token.count">
              ｜ Token <b class="gain">{{ big(sums.token.total, 'token') }}</b>
              <span class="upfrom">（{{ sums.token.count }} 个号）</span>
            </template>
            <span v-if="sums.snap.credit.count" class="upfrom">
              ｜ 旧积分快照 {{ sums.snap.credit.total }}（{{ sums.snap.credit.count }} 个号）
            </span>
            <span v-if="sums.snap.token.count" class="upfrom">
              ｜ 旧 Token 快照 {{ sums.snap.token.total }}（{{ sums.snap.token.count }} 个号）
            </span>
            <span v-if="sums.snap.unitless.count" class="upfrom">
              ｜ 无单位快照 {{ sums.snap.unitless.count }} 条
            </span>
          </p>
        </div>
        <div class="hbtns">
          <button class="sh-btn primary" :disabled="runningAll" @click="signEverything">
            {{ runningAll ? '签到中…' : '一键签到' }}
          </button>
          <button class="sh-btn ghost" :disabled="refreshing" @click="refreshBalancesOf()">
            {{ refreshing ? '读取中…' : '刷新余额' }}
          </button>
        </div>
      </div>

      <div class="rem">
        <div class="rem-top">
          <div>
            <div class="rem-title">每日签到提醒（手机通知）</div>
            <div class="sh-sub">
              {{ remNext ? `下次提醒：${new Date(remNext).toLocaleString(undefined, { hour12: false })}` : '每天到点发通知提醒你来签到' }}
            </div>
          </div>
          <button class="sh-switch" :class="{ on: remOn }" :disabled="remBusy" aria-label="每日提醒开关" @click="saveReminder(!remOn)"></button>
        </div>
        <div class="rem-time">
          <label>时间</label>
          <input v-model.number="remHour" class="sh-input num" type="number" min="0" max="23" />
          <span>:</span>
          <input v-model.number="remMin" class="sh-input num" type="number" min="0" max="59" />
          <button class="sh-btn" :disabled="remBusy" @click="saveReminder(remOn)">保存时间</button>
          <button class="sh-btn ghost" @click="tryNotify">测试通知</button>
        </div>
        <p v-if="!reminderAvailable()" class="sh-sub">提醒只在 Android 版里生效。</p>
        <p v-if="remErr" class="sh-note bad">{{ remErr }}</p>
      </div>

      <p v-if="toast" class="sh-note ok toast" @click="toast = ''">{{ toast }}</p>
    </header>

    <section v-if="runLines.length" class="sh-card run">
      <button class="runhead" @click="runOpen = !runOpen">
        <div class="runmain">
          <div class="runtitle">{{ runTitle }}</div>
          <div class="runmeta">
            {{ fmtTime(runAt) }} · 成功 {{ runOk }}/{{ runLines.length }}
            <template v-if="runGain"> · 本次实际入池 <b class="gain">+{{ runGain }} 分</b></template>
            <template v-else> · 本次无新增入池积分</template>
          </div>
        </div>
        <span class="arrow" :class="{ up: runOpen }">⌃</span>
      </button>

      <div v-if="runOpen" class="runlist">
        <div v-for="l in runLines" :key="l.key" class="runrow" :class="l.status">
          <div class="runleft">
            <span class="runprov">{{ l.provider }}</span>
            <span class="runacc">{{ l.account }}</span>
          </div>
          <div class="runright">
            <span class="runpts" :class="{ zero: l.kind === 'balance' ? l.status !== 'ok' : !l.points }">
              <template v-if="l.kind === 'balance'">
                {{ l.status === 'ok' ? `余额 ${l.points}` : statusText(l.status) }}
              </template>
              <template v-else>{{ l.points ? `+${l.points}` : statusText(l.status) }}</template>
            </span>
          </div>
          <div class="runmsg">{{ l.text }}</div>
        </div>
        <p v-if="!runGain" class="sh-sub">
          这次上游都没返回积分数（有的渠道只给「签到成功」不回分）；点账号里的「积分明细」能看到每个号的历史，
          点「刷新积分」则去读上游现在还剩多少。
        </p>
      </div>
    </section>

    <p v-if="!groups.length" class="sh-note">
      账号池还是空的。先去「账号」页登录或添加账号，再回来签到。
    </p>

    <section v-for="g in groups" :key="g.provider.id" class="sh-card gcard">
      <div class="grow" @click="toggleExpand(g.provider.id)">
        <BrandIcon :id="g.provider.id" :name="g.provider.name" :size="38" />
        <div class="gmain">
          <div class="gname">{{ g.provider.name }}</div>
          <div class="gmeta">
            {{ g.total }} 个账号 · 今日已签 {{ g.signedToday }} · 今日 +{{ g.todayGain }} 分 · 积分池 {{ g.pool }}
            <template v-if="providerBalanceTotal(g.provider.id)"> · 上游 {{ providerBalanceTotal(g.provider.id) }}</template>
            <template v-if="providerBalanceTotal(g.provider.id, 'token')">
              · Token {{ big(providerBalanceTotal(g.provider.id, 'token'), 'token') }}
            </template>
            <span v-if="g.expiringSoon" class="soon">（{{ g.expiringSoon }} 分 7 天内到期）</span>
          </div>
        </div>
        <span class="sh-pill" :class="g.supported ? (g.signedToday >= g.total ? 'ok' : 'warn') : ''">
          {{ g.supported ? (g.signedToday >= g.total ? '今日已签' : g.signedToday ? '部分已签' : '待签到') : '网页签到' }}
        </span>
        <span class="arrow" :class="{ up: expanded === g.provider.id }">⌃</span>
      </div>

      <div class="gops">
        <button v-if="g.supported" class="sh-btn ok" :disabled="busy.startsWith('g:') || busy.startsWith('g')" @click="signProvider(g)">
          {{ busy === `g:${g.provider.id}` ? '签到中…' : '一键领取' }}
        </button>
        <button v-else class="sh-btn" @click="webCheckin(g.provider)">网页签到</button>
      </div>

      <div v-if="expanded === g.provider.id" class="items">
        <div v-for="it in g.items" :key="it.id" class="item" :class="{ off: it.enabled === false }">
          <div class="irow">
            <span class="iname">{{ it.nickname }}</span>
            <span class="sh-pill" :class="checkedInToday(it) ? 'ok' : ''">
              {{ checkedInToday(it) ? '今日已签' : it.lastCheckin?.status === 'fail' ? '上次失败' : '未签' }}
            </span>
          </div>
          <div class="imeta">{{ accountMeta(it) }}</div>
          <div class="iops">
            <button v-if="g.supported" class="sh-btn" :disabled="busy === it.id" @click="signOne(it)">
              {{ busy === it.id ? '签到中…' : '签到' }}
            </button>
            <button class="sh-btn ghost" @click="detailId = detailId === it.id ? '' : it.id">
              {{ detailId === it.id ? '收起明细' : '积分明细' }}
            </button>
          </div>

          <div v-if="detailId === it.id" class="idetail">
            <div class="dline">
              <span class="dlabel">上游余额</span>
              <span class="dval">
                {{ balanceLabel(it) }}
                <template v-if="it.balance">· {{ fmtTime(it.balance.at) }}</template>
                <button class="dref" :disabled="refreshing" @click="refreshBalancesOf([it.id])">刷新</button>
              </span>
            </div>
            <div v-if="it.balance" class="dmsg">
              <template>{{ it.balance.message }}</template>
              <template v-if="it.balance.candidates && it.balance.candidates.length">
                <div class="dcand">
                  接口里的数字：
                  <span v-for="(c, i) in candList(it)" :key="i" class="cand">{{ c }}</span>
                </div>
              </template>
              <template v-if="it.balance.raw">｜上游原文：{{ it.balance.raw }}</template>
            </div>

            <div class="dline">
              <span class="dlabel">上次签到</span>
              <span class="dval">
                {{ it.lastCheckin ? `${fmtTime(it.lastCheckin.at)} · ${statusText(it.lastCheckin.status)}${it.lastCheckin.points ? ' ' + it.lastCheckin.points : ''}` : '还没签过' }}
              </span>
            </div>
            <div v-if="it.lastCheckin?.message" class="dmsg">{{ it.lastCheckin.message }}</div>

            <div class="dsub">积分批次（先用临期的）</div>
            <div v-if="!poolOf(it).length" class="dval">还没有积分入池</div>
            <div v-for="b in poolOf(it)" :key="b.id" class="dbatch" :class="{ dead: b.expired }">
              <span class="bamt">+{{ b.amount }}</span>
              <span class="bsrc">{{ b.source }}</span>
              <span class="bexp">{{ b.expired ? '已过期' : fmtDay(b.expireAt) + ' 到期' }}</span>
              <span class="bdate">{{ fmtDay(b.createdAt) }} 入账</span>
            </div>

            <div class="dsub">最近签到记录</div>
            <div v-if="!it.checkinHistory?.length" class="dval">没有记录</div>
            <div v-for="(h, i) in (it.checkinHistory ?? []).slice(0, 6)" :key="i" class="dlog" :class="h.status">
              <span class="lt">{{ fmtTime(h.at) }}</span>
              <span class="ls">{{ statusText(h.status) }}{{ h.points ? ' ' + h.points : '' }}</span>
              <span class="lm">{{ h.message }}</span>
            </div>
          </div>
        </div>
        <p v-if="!g.supported" class="sh-sub">
          该渠道暂未公开签到接口/参数，本机无法自动调用（不编造接口）。点上面「网页签到」在应用内打开官网手动领；签到后可在账号积分池里记一笔。
        </p>
      </div>
    </section>

    <p class="sh-sub foot">
      积分池规则：每个账号的积分按批次记到期时间，<b>消费/核销时永远先用临期的</b>（FEFO），过期批次自动作废。
    </p>
  </div>
</template>

<style scoped>
.sh-sub.up {
  margin-top: 4px;
}
.upfrom {
  color: var(--muted);
  font-size: 11px;
}
.hbtns {
  display: flex;
  gap: 6px;
  flex: none;
}
.hbtns .sh-btn {
  padding: 8px 12px;
  font-size: 12.5px;
  white-space: nowrap;
}
.dcand {
  margin-top: 4px;
  line-height: 1.7;
}
.cand {
  display: inline-block;
  margin: 0 6px 0 0;
  padding: 0 6px;
  border-radius: 6px;
  background: var(--tile-soft);
  font-size: 10.5px;
  word-break: break-all;
}
.dref {
  margin-left: 6px;
  padding: 2px 8px;
  font-size: 10.5px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--accent-ink);
  cursor: pointer;
}
/* ---- 本次签到明细 ---- */
.run {
  padding: 12px 13px;
  margin-bottom: 10px;
}
.runhead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  background: transparent;
  border: 0;
  padding: 0;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.runmain {
  min-width: 0;
}
.runtitle {
  font-size: 14px;
  font-weight: 650;
}
.runmeta {
  margin-top: 3px;
  font-size: 11.5px;
  color: var(--muted);
}
.gain {
  color: var(--ok-ink);
}
.runlist {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px dashed var(--line);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.runrow {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 2px 8px;
  padding: 8px 10px;
  border-radius: 12px;
  background: var(--tile);
  border: 1px solid var(--line);
  font-size: 12px;
}
.runrow.fail {
  border-color: rgba(255, 120, 120, 0.35);
}
.runleft {
  display: flex;
  gap: 6px;
  align-items: center;
  min-width: 0;
}
.runprov {
  color: var(--muted);
  flex: none;
  font-size: 11px;
}
.runacc {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.runright {
  text-align: right;
}
.runpts {
  font-weight: 700;
  color: var(--ok-ink);
}
.runpts.zero {
  color: var(--muted);
  font-weight: 500;
  font-size: 11px;
}
.runrow.fail .runpts.zero {
  color: var(--warn-ink);
}
.runmsg {
  grid-column: 1 / -1;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.5;
  word-break: break-all;
}

/* ---- 单账号积分明细 ---- */
.idetail {
  margin-top: 9px;
  padding: 9px 10px;
  border-radius: 12px;
  background: var(--tile);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 11.5px;
}
.dline {
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.dlabel {
  color: var(--muted);
  flex: none;
}
.dval {
  color: var(--text);
  word-break: break-all;
}
.dmsg {
  color: var(--muted);
  line-height: 1.5;
  word-break: break-all;
}
.dsub {
  margin-top: 5px;
  color: var(--accent-ink);
  font-size: 11px;
}
.dbatch {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: baseline;
  padding: 5px 8px;
  border-radius: 9px;
  background: var(--card-2);
}
.dbatch.dead {
  opacity: 0.45;
}
.bamt {
  font-weight: 700;
  color: var(--ok-ink);
}
.bsrc {
  color: var(--text);
}
.bexp,
.bdate {
  color: var(--muted);
  font-size: 10.5px;
}
.dlog {
  display: grid;
  grid-template-columns: auto auto 1fr;
  gap: 6px;
  padding: 4px 0;
  border-top: 1px dashed var(--line);
  color: var(--muted);
  font-size: 10.5px;
}
.dlog .ls {
  color: var(--text);
  white-space: nowrap;
}
.dlog .lm {
  word-break: break-all;
}

.head {
  padding: 16px;
}
.hrow {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
}
.rem {
  margin-top: 12px;
  padding: 11px;
  border-radius: 14px;
  background: var(--tile);
  border: 1px solid var(--line);
}
.rem-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.rem-title {
  font-size: 13px;
  font-weight: 600;
}
.rem-time {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 9px;
  font-size: 12px;
  color: var(--muted);
  flex-wrap: wrap;
}
.num {
  width: 58px;
  text-align: center;
  padding: 7px 4px;
}
.toast {
  cursor: pointer;
  word-break: break-all;
}
.foot {
  margin: 4px 2px 0;
  line-height: 1.7;
}
.gcard {
  padding: 12px 13px;
  margin-bottom: 10px;
}
.grow {
  display: flex;
  align-items: center;
  gap: 9px;
  cursor: pointer;
}
.gicon {
  flex: none;
  width: 36px;
  height: 36px;
  border-radius: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 800;
  color: #fff;
  background: linear-gradient(135deg, #3f6dff, #7a5cff);
}
.gmain {
  flex: 1;
  min-width: 0;
}
.gname {
  font-size: 14px;
  font-weight: 650;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.gmeta {
  margin-top: 2px;
  font-size: 11px;
  color: var(--muted);
}
.soon {
  color: var(--warn-ink);
}
.arrow {
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--muted);
  font-size: 11px;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: transform 0.15s ease;
}
.arrow.up {
  transform: rotate(180deg);
  color: var(--accent-ink);
  border-color: var(--accent);
}
.gops {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}
.gops > * {
  flex: 1;
}
.items {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px dashed var(--line);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.item {
  padding: 10px;
  border-radius: 13px;
  background: var(--tile);
  border: 1px solid var(--line);
}
.item.off {
  opacity: 0.6;
}
.irow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.iname {
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.imeta {
  margin-top: 4px;
  font-size: 11px;
  color: var(--muted);
}
.iops {
  display: flex;
  gap: 6px;
  margin-top: 8px;
}
.iops > * {
  flex: 1;
  padding: 7px 4px;
  font-size: 11.5px;
}
</style>
