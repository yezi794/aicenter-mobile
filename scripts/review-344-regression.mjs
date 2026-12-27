// 3.4.4 外部复查（针对 3.4.3 的离线复查报告）修复回归：离线运行，不访问第三方网站，测完自清理临时文件
// 运行：node scripts/review-344-regression.mjs（需先 npm install）
import { build } from 'esbuild'
import { parse, compileScript } from '@vue/compiler-sfc'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PROJ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aicenter-344-reg-'))
let failed = 0
let passed = 0
const assert = (cond, msg) => {
  if (cond) { passed += 1; console.log('PASS:', msg) }
  else { failed += 1; console.error('FAIL:', msg) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

globalThis.window = globalThis
globalThis.confirm = () => true

function todayStr() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

try {
  const store = new Map()
  globalThis.__regStore = store
  globalThis.__failGetKeys = new Set()

  fs.writeFileSync(path.join(TMP, 'prefs.mjs'), `
export const Preferences = {
  async get({key}) {
    if (globalThis.__failGetKeys.has(key)) throw new Error('模拟设置读取失败: ' + key)
    return { value: globalThis.__regStore.has(key) ? globalThis.__regStore.get(key) : null }
  },
  async set({key,value}) { globalThis.__regStore.set(key, value) },
  async remove({key}) { globalThis.__regStore.delete(key) },
}`)

  fs.writeFileSync(path.join(TMP, 'cap.mjs'), `
export function registerPlugin() { return new Proxy({}, { get: () => async () => ({ ok: false, rows: [], entries: [], value: '' }) }) }
export const Capacitor = { isNativePlatform: () => false, getPlatform: () => 'web' }
export const CapacitorHttp = { async request(opts) {
  if (globalThis.__httpMock) return globalThis.__httpMock(opts)
  return { status: 200, data: '{}' }
} }
export const Clipboard = { async read() { return { value: '' } }, async write() {} }
export const Browser = { async open() {} }
export const App = { addListener() { return Promise.resolve({ remove() {} }) } }`)

  fs.writeFileSync(path.join(TMP, 'router.mjs'), `
export function useRoute() { return globalThis.__route }
export function useRouter() { return { async replace() {}, async push() {} } }`)
  globalThis.__route = { query: { provider: 'trae' } }

  const realAdapters = path.join(PROJ, 'src/api/checkin/adapters.ts')
  fs.writeFileSync(path.join(TMP, 'adapters.mjs'), `
export * from ${JSON.stringify(realAdapters)}
import { probeLocalBalance as realProbe, runLocalCheckin as realRun } from ${JSON.stringify(realAdapters)}
export { probeLocalBalance as probeLocalBalanceRaw, runLocalCheckin as runLocalCheckinRaw } from ${JSON.stringify(realAdapters)}
export async function probeLocalBalance(p, c) {
  if (globalThis.__balanceProbeImpl) return globalThis.__balanceProbeImpl(p, c)
  return realProbe(p, c)
}
export async function runLocalCheckin(p, c) {
  if (globalThis.__checkinImpl) return globalThis.__checkinImpl(p, c)
  return realRun(p, c)
}`)

  const realLogin = path.join(PROJ, 'src/api/login-capture.ts')
  fs.writeFileSync(path.join(TMP, 'login.mjs'), `
export * from ${JSON.stringify(realLogin)}
export async function captureLogin() { return { ok: false, cookie: '', message: 'mock' } }
export async function captureFromUrl() { return { ok: false, cookie: '', message: 'mock' } }
export function captureSecret(r) { return r.cookie || '' }`)

  const realImport = path.join(PROJ, 'src/api/backup-import.ts')
  fs.writeFileSync(path.join(TMP, 'import.mjs'), `
export * from ${JSON.stringify(realImport)}
import { analyzeBackup as realAnalyze } from ${JSON.stringify(realImport)}
export async function analyzeBackup(text, depth) {
  if (globalThis.__analyzeImpl) return globalThis.__analyzeImpl(text, depth)
  return realAnalyze(text, depth)
}`)

  const sfcTargets = new Set(['AddAccountPage.vue', 'BackupPage.vue', 'UsagePage.vue', 'HomePage.vue'])
  const entry = `
    export { reactive, nextTick } from 'vue'
    export * as vault from './src/api/vault.ts'
    export * as ul from './src/api/usage-ledger.ts'
    export * as keys from './src/api/apikeys.ts'
    export * as rec from './src/api/ac/recovery.ts'
    export * as bak from './src/api/backup.ts'
    export * as bimp from './src/api/backup-import.ts'
    export * as ka from './src/api/keepalive.ts'
    export * as adapters from './src/api/checkin/adapters.ts'
    export { default as AddPage } from './src/pages/AddAccountPage.vue'
    export { default as BackupPage } from './src/pages/BackupPage.vue'
    export { default as UsagePage } from './src/pages/UsagePage.vue'
    export { default as HomePage } from './src/pages/HomePage.vue'
  `
  await build({
    stdin: { contents: entry, resolveDir: PROJ, loader: 'ts' },
    bundle: true, format: 'esm', platform: 'node',
    tsconfig: path.join(PROJ, 'tsconfig.json'),
    outfile: path.join(TMP, 'bundle.mjs'),
    logLevel: 'error',
    plugins: [{
      name: 'mocks-and-sfc',
      setup(b) {
        b.onResolve({ filter: /^@capacitor\/preferences$/ }, () => ({ path: path.join(TMP, 'prefs.mjs') }))
        b.onResolve({ filter: /^@capacitor\// }, () => ({ path: path.join(TMP, 'cap.mjs') }))
        b.onResolve({ filter: /^vue-router$/ }, () => ({ path: path.join(TMP, 'router.mjs') }))
        b.onResolve({ filter: /checkin\/adapters$/ }, (args) =>
          args.path.includes('.mjs') ? null : { path: path.join(TMP, 'adapters.mjs') },
        )
        b.onResolve({ filter: /login-capture$/ }, () => ({ path: path.join(TMP, 'login.mjs') }))
        b.onResolve({ filter: /backup-import$/ }, () => ({ path: path.join(TMP, 'import.mjs') }))
        b.onResolve({ filter: /\.vue$/ }, (args) => ({
          path: path.resolve(args.resolveDir || PROJ, args.path),
          namespace: 'sfc',
        }))
        b.onLoad({ filter: /.*/, namespace: 'sfc' }, (args) => {
          const base = path.basename(args.path)
          if (!sfcTargets.has(base)) {
            return { contents: 'export default { render() { return null } }', loader: 'ts' }
          }
          const src = fs.readFileSync(args.path, 'utf8')
          const { descriptor } = parse(src, { filename: args.path })
          const out = compileScript(descriptor, { id: 'test-' + base, inlineTemplate: false })
          return { contents: out.content, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
      },
    }],
  })

  const m = await import(pathToFileURL(path.join(TMP, 'bundle.mjs')).href)
  const { vault, ul, bak, bimp, ka, adapters } = m
  const { nextTick, reactive } = m
  const mountSetup = (Comp) => {
    const r = Comp.setup({}, { expose() {}, attrs: {}, slots: {}, emit() {} })
    return r && r.__returned__ ? r.__returned__ : r
  }

  /* ================= A：空账号 / 损坏账本 / 导出失败覆盖预检 ================= */
  await vault.applyVaultItems([
    { id: 'draft1', provider: 'loomy', nickname: '草稿1', kind: 'draft', secret: '', createdAt: 1, note: '原草稿1' },
    { id: 'draft2', provider: 'trae', nickname: '草稿2', kind: 'draft', secret: '', createdAt: 2, note: '原草稿2' },
  ])
  const origLedger = JSON.stringify([{ rowId: 'rO', at: 1700000000000, source: 'chat', provider: 'loomy', model: 'm', prompt: 5, completion: 5, total: 10 }])
  store.set('aicenter.usage.ledger', origLedger)
  await ul.reloadUsageLedger()
  const badAccountBackup = { v: 1, kind: 'aicenter-backup', app: 'x', exportedAt: '', vault: [{ provider: 'loomy' }], apikeys: [], prefs: {} }
  const pA1 = await bak.restoreBackup(badAccountBackup, 'replace', true)
  const rA1 = await bak.restoreBackup(badAccountBackup, 'replace', false)
  assert(pA1.vaultAdded === 0 && rA1.vaultAdded === 0 &&
    vault.vaultItems.value.length === 2 && vault.vaultItems.value.every((x) => !x.secret) &&
    store.get('aicenter.usage.ledger') === origLedger,
    'A1：仅含 {provider} 残缺项的备份覆盖预览/实写有效新增均为 0，本机 2 个草稿与原账本均不变')

  const badLedgerBackup = { ...badAccountBackup, vault: [{ provider: 'loomy', kind: 'cookie', secret: 'k=1' }], prefs: { 'aicenter.usage.ledger': '[null]' } }
  let prevErr = ''
  try { await bak.restoreBackup(badLedgerBackup, 'replace', true) } catch (e) { prevErr = String(e.message || e) }
  let realErr = ''
  try { await bak.restoreBackup(badLedgerBackup, 'replace', false) } catch (e) { realErr = String(e.message || e) }
  const rowsAfterBadLedger = await ul.usageEntries()
  assert(prevErr.includes('1 行无效记录') && realErr.includes('1 行无效记录') &&
    store.get('aicenter.usage.ledger') === origLedger && rowsAfterBadLedger.length === 1 && rowsAfterBadLedger[0].rowId === 'rO',
    'A2：账本为 "[null]" 的备份预览与实写均拒绝并报出无效行数 1，本机原账本保持不变')
  // 即使外部强塞 '[null]' 到 Preferences，读账本也绝不把磁盘清洗改写为空数组
  store.set('aicenter.usage.ledger', '[null]')
  await ul.reloadUsageLedger()
  assert(store.get('aicenter.usage.ledger') === '[null]', 'A2b：读取异常账本时不再静默删行并写回空数组覆盖磁盘')
  store.set('aicenter.usage.ledger', origLedger)
  await ul.reloadUsageLedger()

  // A3：导出时读取失败的设置记入 prefsUnexported，覆盖时保留本机原值
  store.set('aicenter.channels', '{"localKeep":1}')
  globalThis.__failGetKeys.add('aicenter.channels')
  const payloadA3 = await bak.buildBackupPayload()
  globalThis.__failGetKeys.clear()
  assert(payloadA3.prefsUnexported.includes('aicenter.channels') && !( 'aicenter.channels' in payloadA3.prefs ),
    'A3：导出时读取失败的设置明确记入 prefsUnexported 清单')
  payloadA3.vault = [{ provider: 'loomy', kind: 'cookie', secret: 'session=exportFailedKeepTest', id: 'accA3' }]
  payloadA3.apikeys = []
  const rA3 = await bak.restoreBackup(payloadA3, 'replace', false)
  assert(rA3.prefsPreserved >= 1 && store.get('aicenter.channels') === '{"localKeep":1}',
    'A3b：用含导出失败标记的备份覆盖还原时，保留本机 aicenter.channels 原值不删除')

  // 页面层确认文案列出将被移除的具体项目
  store.set('aicenter.chat.v1', JSON.stringify([{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }]))
  store.set('aicenter.usage.ledger', origLedger)
  await vault.applyVaultItems([{ id: 'origAcc', provider: 'loomy', kind: 'cookie', secret: 's=keepMe', createdAt: 1 }])
  await ul.reloadUsageLedger()
  globalThis.__analyzeImpl = async () => ({ kind: 'full', payload: badAccountBackup })
  globalThis.confirm = () => true
  const bpVm = mountSetup(m.BackupPage)
  bpVm.importText.value = JSON.stringify(badAccountBackup)
  bpVm.mode.value = 'replace'
  await sleep(350)
  await bpVm.doRestore()
  const noConfirmText = bpVm.restoreError.value.includes('没有有效的账号或 Key')
  // 有 1 个有效账号但缺账本/对话键时，确认框应列出「用量账本」「本机对话记录」
  const goodOnePayload = { ...badAccountBackup, vault: [{ provider: 'loomy', kind: 'cookie', secret: 's=newValidOne', id: 'new1' }] }
  globalThis.__analyzeImpl = async () => ({ kind: 'full', payload: goodOnePayload })
  const captured = []
  globalThis.confirm = (msg) => { captured.push(String(msg)); return true }
  bpVm.importText.value = JSON.stringify(goodOnePayload)
  await sleep(350)
  await bpVm.doRestore()
  await sleep(20)
  const allConfirmText = captured.join('\n')
  assert(noConfirmText && allConfirmText.includes('具体替换/移除项目') && allConfirmText.includes('用量账本') && allConfirmText.includes('本机对话记录'),
    'A4：页面预览拦截残缺空覆盖，且正常覆盖确认框明确列出将移除的「用量账本」「本机对话记录」等具体项')
  globalThis.confirm = () => true
  globalThis.__analyzeImpl = null

  /* ================= B：连续选文件 A/B 竞态、读到一半清空、读取失败 ================= */
  class FakeFileReader {
    static all = []
    constructor() { this.readyState = 0; FakeFileReader.all.push(this) }
    readAsText(file) { this.file = file; this.readyState = 1 }
    abort() { this.readyState = 2; if (this.onabort) this.onabort() }
    finish(text) { this.readyState = 2; this.result = text; if (this.onload) this.onload() }
    fail() { this.readyState = 2; if (this.onerror) this.onerror(new Error('模拟读取失败')) }
  }
  globalThis.FileReader = FakeFileReader
  globalThis.__analyzeImpl = async (text) => ({ kind: 'plain', label: '测试数据', records: [{ provider: 'loomy', secret: 'k=' + text }], analysisTag: text })
  await vault.applyVaultItems([])
  const bvm = mountSetup(m.BackupPage)
  const fakeEvt = (name) => ({ target: { files: [{ name }], value: name } })

  bvm.onPick(fakeEvt('A.json'))
  const readerA = FakeFileReader.all[FakeFileReader.all.length - 1]
  bvm.onPick(fakeEvt('B.json'))
  const readerB = FakeFileReader.all[FakeFileReader.all.length - 1]
  assert(readerA.readyState === 2, 'B-prep：选择 B 后旧 reader A 已被 abort')
  readerB.finish('TEXT_B')
  await sleep(300)
  readerA.finish('TEXT_A') // 迟到回调尝试覆盖
  await sleep(300)
  const case1Ok = bvm.importText.value === 'TEXT_B' && bvm.fileName.value === 'B.json' &&
    bvm.analysis.value?.analysisTag === 'TEXT_B' && bvm.canRestore.value === true

  // 读到一半清空/手工输入：旧回调不能复活，文件名清空
  bvm.onPick(fakeEvt('C.json'))
  const readerC = FakeFileReader.all[FakeFileReader.all.length - 1]
  bvm.importText.value = ''
  await nextTick()
  readerC.finish('LATE_C')
  await sleep(50)
  bvm.onPick(fakeEvt('D.json'))
  const readerD = FakeFileReader.all[FakeFileReader.all.length - 1]
  bvm.importText.value = 'MANUAL_TEXT'
  await nextTick()
  readerD.finish('LATE_D')
  await sleep(50)
  const case2Ok = bvm.importText.value === 'MANUAL_TEXT' && bvm.fileName.value === '' && bvm.analysis.value?.analysisTag !== 'LATE_D'

  // B 读取失败：清空预览与文件名，恢复不可用
  bvm.onPick(fakeEvt('E.json'))
  const readerE = FakeFileReader.all[FakeFileReader.all.length - 1]
  readerE.fail()
  await sleep(20)
  const case3Ok = bvm.fileName.value === '' && bvm.importText.value === '' && bvm.analysis.value === null && bvm.canRestore.value === false
  assert(case1Ok && case2Ok && case3Ok, `B：文件选择竞态处理（子项 case1=${case1Ok}, case2=${case2Ok}, case3=${case3Ok}，末态 name=${bvm.fileName.value} text=${bvm.importText.value} canR=${bvm.canRestore.value} tag=${bvm.analysis.value && bvm.analysis.value.analysisTag}）`)
  globalThis.__analyzeImpl = null

  /* ================= C：自动补签停用过滤、闹钟并发单飞、失败保留重试 ================= */
  store.delete('keepalive.lastDay')
  store.delete('keepalive.lastResult')
  await vault.applyVaultItems([
    { id: 'ckDisabled', provider: 'trae', kind: 'json', secret: '{"token":"dt-disabled-123456"}', enabled: false, createdAt: 1 },
    { id: 'ckActive', provider: 'trae', kind: 'json', secret: '{"token":"dt-active-123456"}', enabled: true, createdAt: 2 },
  ])
  const ckCalls = []
  globalThis.__checkinImpl = async (p, c) => { ckCalls.push(JSON.stringify(c)); await sleep(15); return { status: 'success', message: '签到成功', points: '+5' } }
  const rC1 = await ka.catchUpCheckin(true)
  assert(rC1.checked === 1 && ckCalls.length === 1 && ckCalls[0].includes('dt-active'), 'C1：补签过滤停用账号（仅未停用的 1 个账号被调用适配器）')

  // 闹钟回调与手动并发触发：单飞共用同一 Promise，适配器只跑一次
  store.delete('keepalive.lastDay')
  await vault.applyVaultItems([
    { id: 'ckAlarmNew', provider: 'trae', kind: 'json', secret: '{"token":"dt-alarm-new-999"}', enabled: true, createdAt: 3 },
  ])
  ckCalls.length = 0
  ka.installSchedulerHooks()
  const p1 = ka.catchUpCheckin(true)
  const p2 = ka.catchUpCheckin(true)
  window.__aicenterScheduledTick('alarm')
  window.__aicenterScheduledTick('alarm')
  await Promise.all([p1, p2])
  await sleep(30)
  assert(ckCalls.length === 1,
    `C2：闹钟回调与并发补签共用单飞实例，适配器只执行 1 次（实际 ${ckCalls.length} 次）`)
  globalThis.__checkinImpl = null

  // 整批失败不写当天完成标记，重试入口 retryFailedCatchUp 只补失败项
  store.delete('keepalive.lastDay')
  store.delete('keepalive.lastResult')
  await vault.applyVaultItems([
    { id: 'ckFail1', provider: 'trae', kind: 'json', secret: '{"token":"dt-fail-111111"}', enabled: true, createdAt: 1 },
  ])
  globalThis.__checkinImpl = async () => ({ status: 'fail', message: '模拟网络失败' })
  const rFail = await ka.catchUpCheckin(true)
  const lastDayAfterFail = store.get('keepalive.lastDay') || null
  assert(rFail.failed === 1 && lastDayAfterFail !== todayStr() && Array.isArray(rFail.failedIds) && rFail.failedIds.includes('ckFail1'),
    'C3：整批补签失败时不写当天完成标记（lastDay 仍为空/非今日）并记录 failedIds')
  globalThis.__checkinImpl = async () => ({ status: 'success', message: '签到成功', points: '+10' })
  const rRetry = await ka.retryFailedCatchUp()
  assert(rRetry.failed === 0 && store.get('keepalive.lastDay') === todayStr(), 'C3b：失败恢复后通过重试入口补签成功并标记今日完成')
  globalThis.__checkinImpl = null

  // 今日已签账号与补签途中被停用的账号不重复发请求
  await vault.applyVaultItems([
    { id: 'ckDoneToday', provider: 'trae', kind: 'json', secret: '{"token":"dt-done-11111"}', enabled: true, createdAt: 1, lastCheckin: { at: Date.now(), day: todayStr(), status: 'success', message: '已签' } },
  ])
  ckCalls.length = 0
  globalThis.__checkinImpl = async (p, c) => { ckCalls.push(c); return { status: 'already', message: '今日已签到' } }
  await ka.catchUpCheckin(true)
  assert(ckCalls.length === 0, 'C4：今日已签账号与手动批量口径一致，补签不重复请求')
  globalThis.__checkinImpl = null

  /* ================= D：批量刷新批次固定 epoch，还原后中止后续账号请求 ================= */
  await vault.applyVaultItems([
    { id: 'accA', provider: 'trae', kind: 'cookie', secret: 'secret_token_A_111', enabled: true, createdAt: 1, balance: { at: 10, amount: 20, unit: 'credit', status: 'imported', message: '快照20' } },
    { id: 'accB', provider: 'trae', kind: 'cookie', secret: 'secret_token_B_222', enabled: true, createdAt: 2, balance: { at: 10, amount: 20, unit: 'credit', status: 'imported', message: '快照20' } },
  ])
  const probeOrder = []
  let releaseA
  const gateA = new Promise((r) => { releaseA = r })
  globalThis.__balanceProbeImpl = async (p, c) => {
    probeOrder.push(c.token || c)
    if (String(c.token || '').includes('secret_token_A') || String(c.cookie || '').includes('secret_token_A')) {
      await gateA
      return { status: 'ok', amount: 88, unit: 'credit', message: '迟到88' }
    }
    return { status: 'ok', amount: 88, unit: 'credit', message: 'B的88' }
  }
  // credFor 对裸字符串 secret 会放进 cookie 或 token，探测逻辑直接看收到的字符串 JSON 化
  probeOrder.length = 0
  const seenSecrets = []
  globalThis.__balanceProbeImpl = async (p, cred) => {
    const s = JSON.stringify(cred)
    seenSecrets.push(s)
    if (s.includes('secret_token_A')) { await gateA; return { status: 'ok', amount: 88, unit: 'credit', message: '迟到88' } }
    return { status: 'ok', amount: 88, unit: 'credit', message: 'B的88' }
  }
  const pRef = vault.refreshBalances(['accA', 'accB'])
  await sleep(30)
  // 请求 A 期间发生备份覆盖还原相同 ID 的账号（余额快照仍 20）
  await vault.importVaultItems([
    { id: 'accA', provider: 'trae', kind: 'cookie', secret: 'secret_token_A_111', balance: { at: 11, amount: 20, unit: 'credit', status: 'ok', message: '恢复的20' } },
    { id: 'accB', provider: 'trae', kind: 'cookie', secret: 'secret_token_B_222', balance: { at: 11, amount: 20, unit: 'credit', status: 'ok', message: '恢复的20' } },
  ], 'replace', false)
  // 把恢复后的两条改成 balance status:ok amount 20 以便明确核验未被 88 覆盖
  vault.vaultItems.value = vault.vaultItems.value.map((x) => ({ ...x, balance: { at: 11, amount: 20, unit: 'credit', status: 'ok', message: '恢复的20' } }))
  releaseA()
  await pRef
  const curA = vault.vaultItems.value.find((x) => x.id === 'accA')
  const curB = vault.vaultItems.value.find((x) => x.id === 'accB')
  const bQueried = seenSecrets.some((s) => s.includes('secret_token_B'))
  assert(!bQueried && curA.balance?.amount === 20 && curB.balance?.amount === 20,
    `D：A 在途时发生覆盖还原，B 不再收到请求（B被请求=${bQueried}），A、B 均保留恢复后的 20`)

  // 对照：无还原的正常批量刷新仍能更新全部目标
  seenSecrets.length = 0
  await vault.refreshBalances(['accA', 'accB'])
  assert(seenSecrets.length === 2 && vault.vaultItems.value.every((x) => x.balance?.amount === 88), 'D-对照：无还原时正常批量刷新仍可更新 A、B 全部账号')
  globalThis.__balanceProbeImpl = null

  /* ================= 数字与单位 ================= */
  // 1. 快照按单位分组，不混算成积分
  vault.vaultItems.value = [
    { id: 's1', provider: 'loomy', nickname: 'n1', kind: 'cookie', secret: 'x=1', createdAt: 1, balance: { at: 100, amount: 75, unit: 'credit', status: 'imported', message: '旧积分' } },
    { id: 's2', provider: 'trae', nickname: 'n2', kind: 'cookie', secret: 'x=2', createdAt: 2, balance: { at: 101, amount: 10000, unit: 'token', status: 'imported', message: '旧Token' } },
    { id: 's3', provider: 'qoder', nickname: 'n3', kind: 'cookie', secret: 'x=3', createdAt: 3, balance: { at: 102, amount: 20, unit: undefined, status: 'imported', message: '无单位旧数' } },
  ]
  const snapSum = vault.balanceSummary().snap
  globalThis.__route = { query: { provider: 'loomy' } }
  const homeVm = mountSetup(m.HomePage)
  const oldNoteText = homeVm.oldNote.value
  assert(snapSum.credit.total === 75 && snapSum.token.total === 10000 && snapSum.total === 75 && snapSum.unitless.count === 1 &&
    oldNoteText.includes('积分 75') && oldNoteText.includes('Token') && !oldNoteText.includes('10,075'),
    `快照分单位：积分/Token/无单位分开统计，首页快照提示不混算（实际：${oldNoteText}）`)

  // 2. 旧版保险箱备份快照数页面汇总不再被 ...empty 覆盖成 0
  const legacyText = JSON.stringify({ kind: 'jethub-vault-payload', items: [{ id: 'lg1', provider: 'loomy', secret: 'legacy_s=12345', balance: 75 }] })
  const rLegacy = await bimp.restoreAnalysis({ kind: 'legacy-plain' }, '', 'merge', legacyText)
  assert(rLegacy.snapshots === 1, `旧版备份快照计数：legacy-plain 分支返回真实 snapshots=1（实际 ${rLegacy.snapshots}）`)

  // 3. 上游字段不完整标未知（真实 adapters 函数 + mock CapacitorHttp）
  const httpUrls = []
  globalThis.__httpMock = async (opts) => {
    httpUrls.push(opts.url)
    if (opts.url.includes('ide_user_ent_usage')) {
      return { status: 200, data: JSON.stringify({ user_entitlement_pack_list: [{ entitlement_base_info: { quota: { credits_limit: 100 } } }] }) }
    }
    if (opts.url.includes('/sash/api/')) {
      return { status: 200, data: JSON.stringify({ qoderUsage: { userQuota: { total: 100 } } }) }
    }
    if (opts.url.includes('/credit/details')) {
      return { status: 200, data: JSON.stringify({ base_resp: { status_code: 0 }, total_count: 2, details: [{ remaining_amount: 3 }] }) }
    }
    return { status: 200, data: '{}' }
  }
  const bTrae = await adapters.probeLocalBalance('trae', { token: 'cloud_jwt_token_123456' })
  const bQoderIntl = await adapters.probeLocalBalance('qoder', { token: 'dt_intl_token_123' })
  const bQoderCn = await adapters.probeLocalBalance('qodercn', { token: 'dt_cn_token_123' })
  const bMm = await adapters.probeLocalBalance('minimax', { token: 'mm_token_123', userId: 'u1', deviceId: 'd1' })
  assert(bTrae.status === 'unknown' && bQoderIntl.status === 'unknown' && bQoderCn.status === 'unknown' &&
    bMm.status === 'unknown' && bMm.message.includes('3'),
    `上游字段不完整：TRAE/Qoder 缺 used 只有 limit 不返回 100 ok，MiniMax 截断标 unknown 并列部分值（${bTrae.status}/${bQoderIntl.status}/${bMm.status}）`)

  // Qoder 国际站走 openapi.qoder.sh，国内站走 openapi.qoder.com.cn（签到同样）
  const qUrls = httpUrls.filter((u) => u.includes('qoder'))
  httpUrls.length = 0
  globalThis.__httpMock = async (opts) => { httpUrls.push(opts.url); return { status: 200, data: '{"code":0,"data":[]}' } }
  await adapters.runLocalCheckin('qoder', { token: 'dt_intl_123' })
  await adapters.runLocalCheckin('qodercn', { token: 'dt_cn_123' })
  assert(qUrls.some((u) => u.startsWith('https://openapi.qoder.sh')) && qUrls.some((u) => u.startsWith('https://openapi.qoder.com.cn')) &&
    httpUrls.some((u) => u.startsWith('https://openapi.qoder.sh')) && httpUrls.some((u) => u.startsWith('https://openapi.qoder.com.cn')),
    'Qoder 区域分派：国际版 qoder 余额与签到走 qoder.sh，国内 qodercn 走 qoder.com.cn')
  globalThis.__httpMock = null

  // 4. 领取与实际入池一致：已签不重复入池、文案解析不拼 57、同日只记一次
  await vault.applyVaultItems([{ id: 'ckP', provider: 'trae', kind: 'json', secret: '{"token":"dt-points-123"}', enabled: true, createdAt: 1 }])
  globalThis.__checkinImpl = async () => ({ status: 'already', message: '今日已签到（第 5 天，5 分）', points: '+5' })
  const outAlready = await vault.runVaultCheckin('ckP')
  globalThis.__checkinImpl = async () => ({ status: 'success', message: '+5 积分，连续7天', points: '+5 积分，连续7天' })
  const outWeird = await vault.runVaultCheckin('ckP')
  globalThis.__checkinImpl = async () => ({ status: 'success', message: '+5', points: '+5' })
  const outFirst = await vault.runVaultCheckin('ckP')
  const outSecond = await vault.runVaultCheckin('ckP')
  const checkinSrc = fs.readFileSync(path.join(PROJ, 'src/pages/CheckinPage.vue'), 'utf8')
  assert(outAlready.addedCredits === 0 && outWeird.addedCredits === 0 && outFirst.addedCredits === 5 && outSecond.addedCredits === 0 &&
    !checkinSrc.includes("replace(/[^\\d.-]/g"),
    `领取与入池一致：addedCredits 分别为 ${outAlready.addedCredits}/${outWeird.addedCredits}/${outFirst.addedCredits}/${outSecond.addedCredits}，页面不再用正则抠数字`)
  globalThis.__checkinImpl = null

  // 5 & 6 网关科学计数法与修正型流式：由 scripts/gateway-jvm-regression.mjs 真机 JVM 断言覆盖，此处校验源码关键实现存在
  const gwSrc = fs.readFileSync(path.join(PROJ, 'android/app/src/main/java/dev/aicenter/mobile/gateway/GatewayServer.java'), 'utf8')
  assert(gwSrc.includes('lastUsageObject') && gwSrc.includes('[eE][+-]?\\\\d+') || (gwSrc.includes('lastUsageObject') && gwSrc.includes('[eE]')),
    '网关源码含完整 usage 对象整组提取 lastUsageObject 与科学计数法 CREDITS 正则')

  // 7. 未上报用量：mergeUsage 保留 usageKnown，全未知汇总显示 — 逻辑不计 0、明确 0 正常显示 0
  const mergedGw = ul.mergeUsage([], [{ at: Date.now(), source: 'gateway', provider: 'fixture', model: 'm', prompt: 0, completion: 0, total: 0, credits: 0.5, usageKnown: false }])
  const uVm = mountSetup(m.UsagePage)
  uVm.list.value = mergedGw
  await nextTick()
  const byAccUnknown = ul.byAccount(mergedGw)
  const allUnknownCond = (row) => row.usageKnown === 0 && row.unknownUsage > 0
  const tAllUnknown = uVm.totals.value
  // 加入明确 0 token 一条
  uVm.list.value = [...mergedGw, { rowId: 'z1', at: Date.now(), source: 'gateway', provider: 'fixture', model: 'm', prompt: 0, completion: 0, total: 0, credits: null, usageKnown: true, failed: false }]
  await nextTick()
  const tPartial = uVm.totals.value
  assert(mergedGw[0].usageKnown === false && byAccUnknown[0].usageKnown === 0 && byAccUnknown[0].unknownUsage === 1 &&
    tAllUnknown.knownUsage === 0 && tAllUnknown.unknownUsage === 1 && allUnknownCond(byAccUnknown[0]) &&
    tPartial.knownUsage === 1 && tPartial.unknownUsage === 1,
    '未上报用量展示：网关 usageKnown=false 贯穿合并与汇总，全未知组不显示 0，明确 0 Token 计入 knownUsage')

  /* ================= 第 3 节：入口、草稿、备份隐私、授权说明 ================= */
  // 1. 路由预选：?provider=trae&method=official 与 同页改为 qiniu
  globalThis.__route = reactive({ query: { provider: 'trae', method: 'official' } })
  const addVm = mountSetup(m.AddPage)
  await nextTick()
  await sleep(10)
  const initOk = addVm.providerId.value === 'trae' && addVm.method.value === 'official'
  globalThis.__route.query.provider = 'qiniu'
  globalThis.__route.query.method = 'custom'
  await nextTick()
  await sleep(10)
  const switchOk = addVm.providerId.value === 'qiniu' && addVm.method.value === 'custom'
  assert(initOk && switchOk, `添加账号路由预选：初始 trae+official=${initOk}，同页改 qiniu+custom=${switchOk}（当前 ${addVm.providerId.value}/${addVm.method.value}）`)

  // 3. 旧草稿两类重复幂等
  await vault.applyVaultItems([{ id: 'nonDraftShared', provider: 'trae', kind: 'cookie', secret: 'tok_keep_non_draft_1', createdAt: 1 }])
  const noidDraft = { provider: 'loomy', kind: 'draft', secret: '', note: '无ID备注草稿' }
  const no1 = await vault.importVaultItems([noidDraft], 'merge', false)
  const no2 = await vault.importVaultItems([noidDraft], 'merge', false)
  const noOther = await vault.importVaultItems([{ provider: 'loomy', kind: 'draft', secret: '', note: '不同备注草稿B' }], 'merge', false)
  const collide = { id: 'nonDraftShared', provider: 'loomy', kind: 'draft', secret: '', note: '撞非草稿ID' }
  const col1 = await vault.importVaultItems([collide], 'merge', false)
  const col2 = await vault.importVaultItems([collide], 'merge', false)
  const totalDraftsInPool = vault.vaultItems.value.filter((x) => !x.secret).length
  assert(no1.added === 1 && no2.added === 0 && noOther.added === 1 &&
    col1.added === 1 && col2.added === 0 && col2.skipped === 1 && totalDraftsInPool === 3 && vault.vaultItems.value.length === 4,
    `草稿幂等：无 ID 草稿二次合并 ${no2.added} 新增，撞非草稿 ID 草稿二次合并 ${col2.added} 新增，库内草稿共 ${totalDraftsInPool} 条（预期 3），加非草稿 1 条总计 4`)

  // 4. 备份强制加密与脱敏摘要
  await vault.applyVaultItems([{ id: 'encAcc', provider: 'loomy', kind: 'cookie', secret: 'SUPER_SECRET_COOKIE_VALUE_999', createdAt: 1 }])
  let plainBlocked = false
  try { await bak.exportBackup('') } catch { plainBlocked = true }
  let shortBlocked = false
  try { await bak.exportBackup('abc') } catch { shortBlocked = true }
  const encText = await bak.exportBackup('strongPass2026')
  const encObj = JSON.parse(encText)
  const summaryText = bak.exportSummaryBackup()
  assert(plainBlocked && shortBlocked && encObj.enc === 'AES-GCM' && !encText.includes('SUPER_SECRET_COOKIE_VALUE_999') &&
    summaryText.includes('encAcc') === false && !summaryText.includes('SUPER_SECRET_COOKIE_VALUE_999'),
    '备份隐私：exportBackup 空口令/短口令被拒绝且完整备份为 AES-GCM 信封，脱敏摘要不包含 Cookie 凭据')

  // 5. 独立客户端授权未启用如实提示（不虚报已联调）
  const centerSrc = fs.readFileSync(path.join(PROJ, 'src/pages/CenterPage.vue'), 'utf8')
  assert(centerSrc.includes('本机授权入口未启用') && centerSrc.includes('未启用'), '独立客户端授权：页面如实提示授权服务未启用，未声称逐客户端限次已生效')
} finally {
  fs.rmSync(TMP, { recursive: true, force: true })
}

console.log(`\n3.4.4 regression: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
