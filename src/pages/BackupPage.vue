<script setup lang="ts">
/**
 * 备份与恢复（纯单机，外加「什么格式都试着吃一口」的导入）。
 *
 * 导出：账号池 + 第三方 Key + OFM/网关设置 → 一份 JSON，完整备份强制口令加密（另可导出不含凭据的脱敏摘要），
 *       原生写到「下载/AICenter」，也可复制到剪贴板兜底。
 * 导入：**电脑端 JetHub 导出的备份也认**（认结构、嗅字段，认不出来就说看到了什么），
 *       支持 合并 / 覆盖还原。
 * ⚠️ 导出内容含全部 Cookie / API Key，页面常驻警告。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { Clipboard } from '@capacitor/clipboard'
import { BACKUP_PREF_KEYS, BACKUP_PREF_LABELS, backupFileName, exportBackup, exportSummaryBackup, summarizePayload } from '@/api/backup'
import { analyzeBackup, restoreAnalysis, type Analysis } from '@/api/backup-import'
import { saveBackupText } from '@/api/native-backup'
import { loadApiKeys, apiKeyEntries } from '@/api/apikeys'
import { loadVault, openText, sealText, vaultCount, vaultItems, type VaultItem } from '@/api/vault'
import { providerName } from '@/api/providers'
import { Preferences } from '@capacitor/preferences'
import { previewText, transaction } from '@/api/ac/recovery'
import { acReady } from '@/api/ac/post'
import { setBackInterceptor } from '@/back'
import { drainUsageLedger, pauseLedgerWrites, reloadUsageLedger } from '@/api/usage-ledger'
import { apiKeyEntries as keysRef, type ApiKeyEntry } from '@/api/apikeys'

const busy = ref(false)
const vaultTotal = ref(0)
const keyTotal = ref(0)

/* ---------------- 导出 ---------------- */
const pass = ref('')
const exportInfo = ref('')
const exportError = ref('')

/* ---------------- 导入 ---------------- */
const importText = ref('')
const fileName = ref('')
const importPass = ref('')
const mode = ref<'merge' | 'replace'>('merge')
const confirmReplace = ref(false)
const restoreInfo = ref('')
const restoreError = ref('')
const analysis = ref<Analysis | null>(null)
const analyzing = ref(false)
const showDiag = ref(false)
const diagCopied = ref(false)
/** 识别出来的条目默认收起，点小箭头展开（一次导 60 多条时列表会顶穿屏幕）。 */
const listOpen = ref(false)
const PREVIEW_LIMIT = 5

const looseRecords = computed(() => (analysis.value?.kind === 'loose' ? analysis.value.records : []))
const looseImportable = computed(() => looseRecords.value.filter((r) => !!r.provider).length)
const looseUnknown = computed(() => looseRecords.value.length - looseImportable.value)
const shownRecords = computed(() =>
  listOpen.value ? looseRecords.value : looseRecords.value.slice(0, PREVIEW_LIMIT),
)
/** 按渠道汇总：`Qoder（中国版）×3 · Loomy（讯飞）×2`，收起时一眼看全。 */
const looseByProvider = computed(() => {
  const map = new Map<string, { name: string; n: number; unknown: boolean }>()
  for (const r of looseRecords.value) {
    const key = r.provider || '(未识别)'
    const hit = map.get(key)
    if (hit) hit.n += 1
    else map.set(key, { name: r.provider ? providerName(r.provider) : '(渠道名认不出)', n: 1, unknown: !r.provider })
  }
  return [...map.values()].sort((a, b) => b.n - a.n)
})

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function mask(secret: string): string {
  const s = secret.trim()
  if (s.length <= 10) return `${s.slice(0, 2)}***`
  return `${s.slice(0, 6)}…${s.slice(-4)}（${s.length} 字符）`
}

const needPass = computed(() => analysis.value?.kind === 'enc' || analysis.value?.kind === 'legacy-enc')
const analyzedForText = ref('')
const canRestore = computed(() => {
  const a = analysis.value
  if (!a || a.kind === 'bad') return false
  if (needPass.value && !importPass.value) return false
  const cur = importText.value.trim()
  return !!cur && cur === analyzedForText.value
})

let analyzeTimer = 0
let analyzeSeq = 0
let pickSeq = 0
let activeReader: FileReader | null = null
let lastFileText = ''

function cancelPendingPick(): void {
  pickSeq += 1
  if (activeReader && activeReader.readyState === 1) activeReader.abort()
  activeReader = null
}

watch(importText, () => {
  // 手工修改/清空文本：文件来源作废（旧 FileReader 回调也不能再写回）
  if (importText.value !== lastFileText) {
    lastFileText = ''
    fileName.value = ''
    cancelPendingPick()
  }
  // 先取消待触发的防抖计时器并自增序号，再处理状态：清空文本后旧结果绝不能复活
  window.clearTimeout(analyzeTimer)
  analyzeSeq += 1
  const seq = analyzeSeq
  restoreInfo.value = ''
  restoreError.value = ''
  confirmReplace.value = false
  analysis.value = null
  analyzedForText.value = ''
  listOpen.value = false
  const text = importText.value.trim()
  if (!text) {
    analyzing.value = false
    return
  }
  analyzeTimer = window.setTimeout(async () => {
    if (seq !== analyzeSeq) return
    analyzing.value = true
    try {
      const result = await analyzeBackup(text)
      if (seq !== analyzeSeq || importText.value.trim() !== text) return
      analysis.value = result
      analyzedForText.value = text
    } catch (e) {
      if (seq !== analyzeSeq) return
      analysis.value = { kind: 'bad', msg: describe(e) }
      analyzedForText.value = text
    } finally {
      if (seq === analyzeSeq) analyzing.value = false
    }
  }, 220)
})

watch([importPass, mode], () => {
  confirmReplace.value = false
  restoreInfo.value = ''
  restoreError.value = ''
})

function resetImport() {
  cancelPendingPick()
  lastFileText = ''
  window.clearTimeout(analyzeTimer)
  analyzeSeq += 1
  analyzing.value = false
  analyzedForText.value = ''
  importText.value = ''
  fileName.value = ''
  importPass.value = ''
  mode.value = 'merge'
  analysis.value = null
}

function onPick(evt: Event) {
  const input = evt.target as HTMLInputElement
  const file = input.files?.[0]
  // 新选择立即使旧 reader 与旧预览失效
  cancelPendingPick()
  const seq = pickSeq
  window.clearTimeout(analyzeTimer)
  analyzeSeq += 1
  analysis.value = null
  analyzedForText.value = ''
  listOpen.value = false
  restoreInfo.value = ''
  restoreError.value = ''
  confirmReplace.value = false
  lastFileText = ''
  importText.value = ''
  if (!file) {
    fileName.value = ''
    input.value = ''
    return
  }
  fileName.value = file.name
  const reader = new FileReader()
  activeReader = reader
  reader.onload = () => {
    if (seq !== pickSeq || activeReader !== reader) return
    activeReader = null
    const text = String(reader.result ?? '')
    lastFileText = text
    importText.value = text
    if (!text.trim()) {
      fileName.value = ''
      restoreError.value = '文件是空的，未导入'
    }
  }
  reader.onerror = () => {
    if (seq !== pickSeq || activeReader !== reader) return
    activeReader = null
    lastFileText = ''
    fileName.value = ''
    importText.value = ''
    analysis.value = null
    analyzedForText.value = ''
    restoreError.value = '读取文件失败，请重试或直接粘贴文本'
  }
  reader.onabort = () => {
    if (activeReader === reader) activeReader = null
  }
  reader.readAsText(file)
  input.value = ''
}

async function copyDiag() {
  const a = analysis.value
  if (!a || a.kind !== 'bad') return
  // 只给「结构层面」的信息：不带文件原文，免得把凭据顺出去。
  const text = '文件结构无法识别，已隐藏原文。'
  try {
    await Clipboard.write({ string: text })
    diagCopied.value = true
    window.setTimeout(() => (diagCopied.value = false), 1800)
  } catch {
    showDiag.value = true
  }
}

/* ---------------- 导出动作 ---------------- */
async function doExport() {
  exportError.value = ''
  exportInfo.value = ''
  if (pass.value.length < 8) {
    exportError.value = '完整备份必须口令加密：口令至少 8 位'
    return
  }
  busy.value = true
  try {
    const text = await exportBackup(pass.value)
    const name = backupFileName(true)
    const r = await saveBackupText(name, text)
    if (r.ok) {
      exportInfo.value = `已保存到「${r.where}」，${fmtSize(r.bytes ?? text.length)}`
    } else {
      exportError.value = `保存失败：${r.error ?? '未知原因'}。可以用下面的「复制」把内容存到别处`
    }
    await loadVault()
    await loadApiKeys()
    syncCounts()
  } catch (e) {
    exportError.value = `导出失败：${describe(e)}`
  } finally {
    busy.value = false
  }
}

async function doSummaryExport() {
  exportError.value = ''
  exportInfo.value = ''
  busy.value = true
  try {
    const text = exportSummaryBackup()
    const r = await saveBackupText(`aicenter-summary-${new Date().toISOString().slice(0, 10)}.json`, text)
    exportInfo.value = r.ok ? `已导出脱敏清单摘要到「${r.where}」（不含 Cookie 与密钥）` : `摘要已生成但保存失败：${r.error ?? ''}（共 ${text.length} 字）`
  } catch (e) {
    exportError.value = `导出摘要失败：${describe(e)}`
  } finally {
    busy.value = false
  }
}

async function doCopy() {
  exportError.value = ''
  exportInfo.value = ''
  if (pass.value.length < 8) {
    exportError.value = '完整备份必须口令加密：口令至少 8 位'
    return
  }
  busy.value = true
  try {
    const text = await exportBackup(pass.value)
    await Clipboard.write({ string: text })
    exportInfo.value = `已复制到剪贴板（${fmtSize(new Blob([text]).size)}），贴到备忘录 / 文件传输助手保存`
  } catch (e) {
    exportError.value = `复制失败：${describe(e)}`
  } finally {
    busy.value = false
  }
}

/* ---------------- 导入动作 ---------------- */
async function doRestore() {
  restoreError.value = ''
  restoreInfo.value = ''
  const a = analysis.value
  const liveText = importText.value.trim()
  if (!a || a.kind === 'bad' || !liveText) {
    restoreError.value = '还没识别出可恢复的内容'
    return
  }
  if (liveText !== analyzedForText.value) {
    restoreError.value = '输入内容刚改过，请等重新识别完成后再点恢复'
    return
  }

  busy.value = true
  try {
    /* 第一步：只算不改 —— 先让用户看清「会加几条、会盖掉什么」。 */
    const plan = await restoreAnalysis(a, importPass.value, mode.value === 'replace' ? 'preview-replace' : 'preview-merge', liveText, true)
    if (importText.value.trim() !== liveText) throw new Error('输入内容已变化，请重新恢复')
    if (mode.value === 'replace' && !plan.vaultAdded && !plan.keysAdded)
      throw new Error('没有有效的账号或 Key，已阻止空备份覆盖')

    const beforeVault = vaultItems.value.length
    const beforeKeys = keysRef.value.length
    // 列出将被替换/移除的具体项目（本机有值但备份未包含且将被清掉的设置、账本与对话条数）
    const removalLines: string[] = []
    const beforeDrafts = vaultItems.value.filter((x) => !x.secret).length
    removalLines.push(`本机原有账号/草稿 ${beforeVault} 条（其中草稿/空条目 ${beforeDrafts} 条）将按上方数量替换`)
    if (mode.value === 'replace' && plan.full) {
      const included = new Set(plan.prefsIncludedKeys ?? [])
      const unexp = new Set(plan.unexportedKeys ?? [])
      const removedKeys: string[] = []
      for (const k of BACKUP_PREF_KEYS) {
        if (included.has(k) || unexp.has(k)) continue
        const curVal = (await Preferences.get({ key: k })).value
        if (!curVal) continue
        let label = BACKUP_PREF_LABELS[k] ?? k
        if (k === 'aicenter.usage.ledger' || k === 'aicenter.chat.v1') {
          try {
            const arr = JSON.parse(curVal)
            if (Array.isArray(arr)) label += `（本机 ${arr.length} 条）`
          } catch { /* 原值格式忽略，只标键名 */ }
        }
        removedKeys.push(label)
      }
      if (removedKeys.length) removalLines.push(`将移除/清掉的本机设置：${removedKeys.join('、')}`)
      if (unexp.size) removalLines.push(`导出失败已保留本机原值的设置 ${unexp.size} 项（不删除）`)
    }
    const removalText = `\n【具体替换/移除项目】\n- ` + removalLines.join('\n- ')
    const afterVault = mode.value === 'replace' ? plan.vaultAdded : beforeVault + plan.vaultAdded
    const afterKeys =
      mode.value === 'replace' ? (plan.full ? plan.keysAdded : beforeKeys) : beforeKeys + plan.keysAdded
    const message =
      previewText(
        {
          vaultAdded: plan.vaultAdded,
          vaultSkipped: plan.vaultSkipped,
          keysAdded: plan.keysAdded,
          keysSkipped: plan.keysSkipped,
          prefsRestored: plan.prefsRestored,
          prefsRemoved: plan.prefsRemoved,
          snapshots: plan.snapshots,
          full: !!plan.full,
          source: plan.source,
        },
        mode.value,
      ) +
      (mode.value === 'replace'
        ? `\n覆盖前后对比：账号 ${beforeVault} → ${afterVault} 个；第三方 Key ${beforeKeys} → ${afterKeys} 个；写入设置 ${plan.prefsRestored} 项、移除设置 ${plan.prefsRemoved} 项。` + removalText
        : '')
    if (!window.confirm(message + '\n\n确认继续？')) {
      restoreInfo.value = '已取消，未更改数据。'
      return
    }
    if (mode.value === 'replace') {
      const second =
        `确认覆盖替换？\n` +
        (plan.full
          ? `将替换：账号变为 ${afterVault} 个、第三方 Key 变为 ${afterKeys} 个（移除原有账号池并覆盖 Key），设置写入 ${plan.prefsRestored} 项、移除 ${plan.prefsRemoved} 项。\n`
          : `只把账号池替换为 ${afterVault} 个；第三方 Key 保持现有 ${beforeKeys} 个不变，设置写入 ${plan.prefsRestored} 项。\n`) +
        (plan.full ? removalText + '\n' : '') +
        '建议先另存一份加密备份。'
      if (!window.confirm(second)) {
        restoreInfo.value = '已取消，未更改数据。'
        return
      }
    }

    /* 第二步：暂停新账本写入并排空已入队任务 → 加密还原点 → 落地 → 失败先磁盘回滚再刷内存。 */
    const resumeLedger = pauseLedgerWrites()
    const oldAccounts: VaultItem[] = vaultItems.value.slice()
    const oldKeys: ApiKeyEntry[] = keysRef.value.slice()
    let result: Awaited<ReturnType<typeof restoreAnalysis>>
    try {
      await drainUsageLedger()
      result = await transaction({
        prefs: {
          get: (o) => Preferences.get(o),
          set: (o) => Preferences.set(o),
          remove: (o) => Preferences.remove(o),
        },
        seal: sealText,
        open: openText,
        ready: async () => {
          await acReady()
          await drainUsageLedger()
        },
        rollback: async () => {
          vaultItems.value = oldAccounts
          keysRef.value = oldKeys
          await reloadUsageLedger()
        },
        apply: async () => {
          if (importText.value.trim() !== liveText) throw new Error('恢复期间输入内容被修改')
          const again = await restoreAnalysis(a, importPass.value, mode.value, liveText)
          const check = previewText(
            {
              vaultAdded: again.vaultAdded,
              vaultSkipped: again.vaultSkipped,
              keysAdded: again.keysAdded,
              keysSkipped: again.keysSkipped,
              prefsRestored: again.prefsRestored,
              prefsRemoved: again.prefsRemoved,
              snapshots: again.snapshots,
              full: !!again.full,
              source: again.source,
            },
            mode.value,
          )
          if (check !== message.split('\n覆盖前后对比')[0])
            throw new Error('数据已变化')
          return again
        },
      })
    } finally {
      try {
        await reloadUsageLedger()
      } catch {
        /* 磁盘回滚失败时已保留保护标记并给出重启提示 */
      }
      resumeLedger()
    }

    const parts = [`来源：${result.source}`, `新增账号 ${result.vaultAdded} 条，跳过重复 ${result.vaultSkipped} 条`]
    if (result.keysAdded || result.keysSkipped) parts.push(`第三方 Key 有效新增 ${result.keysAdded} 个、跳过 ${result.keysSkipped} 个`)
    if (result.prefsRestored || result.prefsRemoved)
      parts.push(`设置写入 ${result.prefsRestored} 项、移除 ${result.prefsRemoved} 项（重开 App 生效）`)
    if (result.snapshots) parts.push(`其中 ${result.snapshots} 条带备份里的旧余额，只作快照，请重开 App 后刷新余额`)
    restoreInfo.value = `恢复成功。${parts.join('；')}`
    await loadVault()
    await loadApiKeys()
    syncCounts()
  } catch (e) {
    const msg = describe(e)
    restoreError.value = /回滚|保护|还原点|空备份|局部备份|请等待|已修改|变化|输入内容/.test(msg)
      ? msg
      : '无法恢复，请检查备份口令、格式与可用空间。'
  } finally {
    busy.value = false
  }
}

/* ---------------- 初始化 ---------------- */
// 恢复/写入中途按物理返回键：拦住，避免半途卸载页面
const unregisterBack = setBackInterceptor(() => {
  if (busy.value) {
    restoreError.value = '正在处理备份数据，请稍候再返回'
    return true
  }
  return false
})
onUnmounted(unregisterBack)

function syncCounts() {
  vaultTotal.value = vaultCount()
  keyTotal.value = apiKeyEntries.value.length
}

onMounted(async () => {
  await loadVault()
  await loadApiKeys()
  syncCounts()
})
</script>

<template>
  <div class="sh-page">
    <header class="sh-card hero">
      <h1 class="sh-title">备份与恢复</h1>
      <p class="sh-sub">账号池 + 第三方 Key + OFM / 网关设置，打成一个文件；电脑端 JetHub 的备份也能导</p>
    </header>

    <div class="sh-note bad">
      导出文件里是未脱敏的 Cookie / API Key，谁拿到都能接管账号。请用口令加密后再存到网盘或电脑。
    </div>

    <!-- 导出 -->
    <section class="sh-card">
      <h2 class="sh-title sm">导出备份</h2>
      <p class="sh-sub">当前本机：账号池 {{ vaultTotal }} 条 · 第三方 Key {{ keyTotal }} 个 · OFM / 网关设置</p>

      <p class="sh-note">完整备份含 Cookie 与密钥，已固定强制口令加密（不提供明文完整备份）。只需查看账号清单时可导出下方脱敏摘要。</p>
      <input
        v-model="pass"
        class="sh-input mt"
        type="password"
        autocomplete="new-password"
        placeholder="备份口令，至少 8 位。恢复时要输入同一个"
      />
      <button class="sh-btn primary block mt" :disabled="busy" @click="doExport">
        {{ busy ? '处理中…' : '加密导出并保存到「下载 / AICenter」' }}
      </button>
      <button class="sh-btn ghost block mt" :disabled="busy" @click="doCopy">复制加密备份内容到剪贴板</button>
      <button class="sh-btn ghost block mt" :disabled="busy" @click="doSummaryExport">导出不含凭据的清单摘要（明文 JSON）</button>

      <div v-if="exportInfo" class="sh-note ok mt">{{ exportInfo }}</div>
      <div v-if="exportError" class="sh-note bad mt">{{ exportError }}</div>
    </section>

    <!-- 恢复 -->
    <section class="sh-card">
      <h2 class="sh-title sm">从备份恢复</h2>
      <p class="sh-sub">
        选一份备份文件（.json），或把内容粘贴到下面。支持本 App 备份、旧版保险箱、电脑端 JetHub 导出的备份（能解出账号就逐条搬进本机保险箱）。
      </p>

      <label class="sh-btn block filebtn">
        选择备份文件
        <input type="file" accept=".json,.txt,application/json,text/plain" hidden @change="onPick" />
      </label>
      <div class="pickedline">
        <span v-if="fileName" class="picked">已选：{{ fileName }}</span>
        <button v-if="importText" class="sh-btn ghost tiny" @click="resetImport">清空</button>
      </div>

      <textarea
        v-model="importText"
        class="sh-input area mt"
        rows="5"
        placeholder="也可以直接把备份文件的全部内容粘贴到这里"
      ></textarea>

      <p v-if="analyzing" class="sh-sub mt">正在识别…</p>

      <template v-if="analysis && !analyzing">
        <div v-if="analysis.kind === 'bad'" class="sh-note bad mt">
          {{ analysis.msg }}
          <template v-if="analysis.diag">
            <button class="diagbtn" @click="showDiag = !showDiag">{{ showDiag ? '收起结构' : '看看读到了什么' }}</button>
            <pre v-if="showDiag" class="diagbox">{{ analysis.diag }}</pre>
            <button class="diagbtn" @click="copyDiag">{{ diagCopied ? '已复制' : '复制这段说明' }}</button>
          </template>
        </div>

        <div v-else-if="analysis.kind === 'full'" class="sh-note ok mt">
          识别到本 App 整机备份：账号池 {{ summarizePayload(analysis.payload).vault }} 条 ·
          第三方 Key {{ summarizePayload(analysis.payload).apikeys }} 个 ·
          设置 {{ summarizePayload(analysis.payload).prefs }} 项
        </div>

        <div v-else-if="analysis.kind === 'enc'" class="sh-note ok mt">
          识别到加密备份（{{ analysis.label }}）：输入备份时设置的口令即可解开
        </div>

        <div v-else-if="analysis.kind === 'legacy-plain'" class="sh-note ok mt">
          识别到旧版保险箱明文：{{ analysis.count }} 条账号
        </div>

        <div v-else-if="analysis.kind === 'legacy-enc'" class="sh-note ok mt">
          识别到旧版加密保险箱：输入备份口令
        </div>

        <div v-else-if="analysis.kind === 'loose'" class="sh-note ok mt">
          识别到 {{ analysis.label }}：<b>可导入 {{ looseImportable }} 条</b>
          <template v-if="looseUnknown">（另有 {{ looseUnknown }} 条渠道名认不出，会跳过）</template>
        </div>
      </template>

      <template v-if="analysis?.kind === 'loose'">
        <div class="rsum">
          <span v-for="(g, i) in looseByProvider" :key="i" class="chip" :class="{ unknown: g.unknown }">
            {{ g.name }} × {{ g.n }}
          </span>
        </div>

        <button class="rhead" @click="listOpen = !listOpen">
          <span>{{ listOpen ? '收起明细' : `展开明细（共 ${looseRecords.length} 条）` }}</span>
          <span class="arrow" :class="{ up: listOpen }">⌄</span>
        </button>

        <ul v-if="listOpen" class="rlist">
          <li v-for="(r, i) in shownRecords" :key="i">
            <span class="rprov" :class="{ unknown: !r.provider }">
              {{ r.provider ? providerName(r.provider) : '未识别' }}
            </span>
            <span class="rname">{{ r.nickname }}</span>
            <span class="rmask mono">{{ mask(r.secret) }}</span>
            <span class="sh-pill">{{ r.kind }}</span>
          </li>
        </ul>
        <p v-else class="sh-sub">点箭头逐条看（渠道 · 昵称 · 凭据掩码）；收起不影响导入，全部会一起搬。</p>
      </template>

      <input
        v-if="needPass"
        v-model="importPass"
        class="sh-input mt"
        type="password"
        autocomplete="off"
        placeholder="备份口令"
      />

      <div v-if="analysis && analysis.kind !== 'bad'" class="mode">
        <button class="sh-btn" :class="{ primary: mode === 'merge' }" @click="mode = 'merge'">合并（只补新的）</button>
        <button class="sh-btn" :class="{ primary: mode === 'replace' }" @click="mode = 'replace'">覆盖还原（清空本机）</button>
      </div>
      <p v-if="mode === 'replace' && analysis && analysis.kind !== 'bad'" class="sh-note bad">
        {{
          analysis.kind === 'full'
            ? '覆盖还原会先清空本机现有账号池、第三方 Key 和相关设置，再写入备份里的内容。'
            : '这份不是完整整机备份：覆盖还原会清空并替换本机现有账号池；第三方 Key 与相关设置只在完整整机备份里才会被替换。'
        }}
      </p>

      <button
        class="sh-btn block mt"
        :class="mode === 'replace' ? 'danger' : 'primary'"
        :disabled="busy || !canRestore"
        @click="doRestore"
      >
        {{ busy ? '恢复中…' : mode === 'replace' && confirmReplace ? '再点一次确认：清空本机并覆盖还原' : '开始恢复' }}
      </button>

      <div v-if="restoreInfo" class="sh-note ok mt">{{ restoreInfo }}</div>
      <div v-if="restoreError" class="sh-note bad mt">{{ restoreError }}</div>
    </section>

    <p class="tail">
      备份文件保存在手机「文件管理 → 下载 → AICenter」；导入时在文件选择器里选它即可。
      如果电脑端导出的是加密二进制（不是 JSON），手机上解不开 —— 请在电脑端导出 JSON / 明文格式。
    </p>
  </div>
</template>

<style scoped>
.hero {
  background: linear-gradient(135deg, rgba(79, 125, 255, 0.16), rgba(79, 125, 255, 0.02)), var(--card);
}
.sh-title.sm {
  font-size: 17px;
  margin-bottom: 6px;
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 12px;
  font-size: 14px;
}
.mt {
  margin-top: 10px;
}
.sh-btn.block {
  width: 100%;
}
.filebtn {
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  text-align: center;
}
.pickedline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.tiny {
  padding: 4px 10px;
  font-size: 12px;
  height: auto;
  min-height: 0;
  flex: none;
}
.picked {
  margin-top: 8px;
  font-size: 12.5px;
  color: var(--ok-ink);
  word-break: break-all;
}
.area {
  width: 100%;
  height: auto;
  min-height: 96px;
  resize: vertical;
  line-height: 1.5;
  font-size: 12.5px;
  padding: 10px 12px;
  box-sizing: border-box;
  font-family: ui-monospace, Menlo, Consolas, monospace;
}
.mode {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin-top: 12px;
}
.diagbtn {
  display: block;
  margin-top: 8px;
  background: transparent;
  border: 0;
  padding: 0;
  color: var(--accent-ink);
  font-size: 12.5px;
  text-decoration: underline;
  cursor: pointer;
}
.diagbox {
  margin: 8px 0 0;
  padding: 10px;
  border-radius: 10px;
  background: var(--card-2);
  border: 1px solid var(--line);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--muted);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 240px;
  overflow: auto;
}
.rlist {
  list-style: none;
  margin: 10px 0 0;
  padding: 0;
  display: grid;
  gap: 6px;
}
.rlist li {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--card-2);
  border: 1px solid var(--line);
  font-size: 12px;
}
.rprov {
  color: var(--accent-ink);
  font-weight: 600;
}
.rprov.unknown {
  color: var(--warn-ink);
}
.rsum {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
}
.chip {
  padding: 4px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  color: var(--text);
  background: var(--card-2);
  border: 1px solid var(--line);
}
.chip.unknown {
  color: var(--warn-ink);
  border-color: var(--warn-ink);
}
.rhead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 10px;
  background: transparent;
  border: 1px solid var(--line);
  color: var(--accent-ink);
  font-size: 12.5px;
  cursor: pointer;
}
.rhead .arrow {
  transition: transform 0.15s ease;
  font-size: 13px;
}
.rhead .arrow.up {
  transform: rotate(180deg);
}
.rname {
  color: var(--text);
}
.rmask {
  color: var(--muted);
  font-size: 11px;
}
.tail {
  font-size: 12px;
  color: var(--muted);
  line-height: 1.6;
  padding: 0 4px 24px;
}
</style>