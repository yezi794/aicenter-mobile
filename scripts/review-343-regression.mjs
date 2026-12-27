// 3.4.3 外部复查 13 项修复回归（离线运行，不访问第三方网站，测完自清理临时文件）
// 运行：node scripts/review-343-regression.mjs（需要 npm install 已执行；esbuild 由 vite 带入）
import { build } from 'esbuild'
import { parse, compileScript } from '@vue/compiler-sfc'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PROJ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aicenter-343-reg-'))
let failed = 0
let passed = 0
const assert = (cond, msg) => {
  if (cond) { passed += 1; console.log('PASS:', msg) }
  else { failed += 1; console.error('FAIL:', msg) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

globalThis.window = globalThis
globalThis.confirm = () => true

try {
  const store = new Map()
  globalThis.__regStore = store
  fs.writeFileSync(path.join(TMP, 'prefs.mjs'), `
export const Preferences = {
  async get({key}) { return { value: globalThis.__regStore.has(key) ? globalThis.__regStore.get(key) : null } },
  async set({key,value}) { globalThis.__regStore.set(key, value) },
  async remove({key}) { globalThis.__regStore.delete(key) },
}`)
  fs.writeFileSync(path.join(TMP, 'cap.mjs'), `
export function registerPlugin() { return new Proxy({}, { get: () => async () => ({ ok: false, rows: [], entries: [] }) }) }
export const Capacitor = { isNativePlatform: () => false, getPlatform: () => 'web' }
export const CapacitorHttp = { async request() { return { status: 200, data: '{}' } } }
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
export async function captureLogin(p, clearBefore) { return globalThis.__capLogin(p, clearBefore) }
export async function captureFromUrl(url, p, clearBefore) { return globalThis.__capFromUrl(url, p, clearBefore) }
export function captureSecret(r) {
  if (r.cookie && r.token) return JSON.stringify({ cookie: r.cookie, access_token: r.token.split('\\u0001')[1] || r.token })
  return r.cookie || ''
}`)

  const realImport = path.join(PROJ, 'src/api/backup-import.ts')
  fs.writeFileSync(path.join(TMP, 'import.mjs'), `
export * from ${JSON.stringify(realImport)}
import { analyzeBackup as realAnalyze } from ${JSON.stringify(realImport)}
export async function analyzeBackup(text, depth) {
  if (globalThis.__analyzeImpl) return globalThis.__analyzeImpl(text, depth)
  return realAnalyze(text, depth)
}`)

  const entry = `
    export * as vault from './src/api/vault.ts'
    export * as ul from './src/api/usage-ledger.ts'
    export * as keys from './src/api/apikeys.ts'
    export * as rec from './src/api/ac/recovery.ts'
    export * as bak from './src/api/backup.ts'
    export * as adapters from './src/api/checkin/adapters.ts'
    export { PROVIDERS } from './src/api/providers.ts'
    export { default as AddPage } from './src/pages/AddAccountPage.vue'
    export { default as BackupPage } from './src/pages/BackupPage.vue'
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
          if (base !== 'AddAccountPage.vue' && base !== 'BackupPage.vue') {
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
  const { vault, ul, keys, rec, bak, adapters, AddPage, BackupPage } = m
  const nextTick = async () => { await Promise.resolve(); await Promise.resolve() }

  /* ============ 02：账本回滚后内存与磁盘一致，下一笔追加不丢 O ============ */
  store.delete('aicenter.usage.ledger')
  await ul.reloadUsageLedger()
  await ul.recordUsage({ source: 'chat', provider: 'p1', model: 'm0', prompt: 1, completion: 1, total: 2 })
  const origRows = await ul.usageEntries()
  const rowO = origRows[0]

  // 场景 A（审查原复现路径）：不走门闩，直接在事务里把磁盘改成 T，模拟回滚后再追加 N
  const prefsApi = {
    get: (o) => Preferences_get(o),
    set: (o) => Preferences_set(o),
    remove: (o) => Preferences_remove(o),
  }
  async function Preferences_get(o) { return { value: store.has(o.key) ? store.get(o.key) : null } }
  async function Preferences_set(o) { store.set(o.key, o.value) }
  async function Preferences_remove(o) { store.delete(o.key) }
  const seal = async (s) => 'ENC:' + Buffer.from(s).toString('base64')
  const open = async (s) => Buffer.from(s.slice(4), 'base64').toString()

  await ul.usageEntries() // 确保内存已加载 O
  try {
    await rec.transaction({
      prefs: prefsApi, seal, open,
      apply: async () => {
        await prefsApi.set({ key: 'aicenter.usage.ledger', value: JSON.stringify([{ ...rowO, rowId: 'T-temp', model: 'TEMP_T' }]) })
        await ul.reloadUsageLedger() // 内存变成 T
        throw new Error('模拟聊天写入失败')
      },
      rollback: async () => { await ul.reloadUsageLedger() },
    })
  } catch { /* 预期回滚 */ }
  await ul.recordUsage({ source: 'chat', provider: 'p1', model: 'm1', prompt: 1, completion: 1, total: 2 })
  const afterA = await ul.usageEntries()
  assert(afterA.some((r) => r.rowId === rowO.rowId) && afterA.length === 2 && !afterA.some((r) => r.model === 'TEMP_T'),
    '02：回滚恢复原账本 O 后，下一笔追加 N 持久化为 N+O（原实现会写成 N+T 丢 O）')

  // 场景 B：门闩在恢复期间拦截并发追加，回滚完成后追加落到 O 上
  const rowN0 = (await ul.usageEntries())[0]
  const resume = ul.pauseLedgerWrites()
  const blockedWrite = ul.recordUsage({ source: 'chat', provider: 'p1', model: 'queued-N', prompt: 1, completion: 1, total: 2 })
  await sleep(20)
  let gateHeld = true
  try {
    await rec.transaction({
      prefs: prefsApi, seal, open,
      apply: async () => {
        await prefsApi.set({ key: 'aicenter.usage.ledger', value: JSON.stringify([{ ...rowO, rowId: 'T2', model: 'T2' }]) })
        throw new Error('模拟失败')
      },
      rollback: async () => { await ul.reloadUsageLedger() },
    })
  } catch {
    gateHeld = (await ul.usageEntries()).every((r) => r.model !== 'queued-N')
  } finally {
    await ul.reloadUsageLedger()
    resume()
  }
  await blockedWrite
  const afterB = await ul.usageEntries()
  assert(gateHeld && afterB.some((r) => r.model === 'queued-N') && afterB.some((r) => r.rowId === rowN0.rowId) && !afterB.some((r) => r.model === 'T2'),
    '02：恢复期间新追加在入队前挂起，回滚与内存刷新完成后才落到原数据上')

  /* ============ 04：空白 Key 拦截与 full 标志 ============ */
  const kBlank = await keys.importApiKeys([{}], 'replace', true)
  const kUrlOnly = await keys.importApiKeys([{ baseUrl: 'https://api.example.com/v1' }], 'merge', true)
  assert(kBlank.added === 0 && kBlank.skipped === 1 && kUrlOnly.added === 1,
    '04：空对象 Key [{}] 被跳过不计入有效新增，只有地址的合法 Key 仍可导入')
  await vault.applyVaultItems([])
  await keys.importApiKeys([], 'replace')
  await vault.importVaultItems([{ id: 'acc0', provider: 'loomy', secret: 'k=12345678' }], 'replace', false)
  const prevEmpty = await bak.restoreBackup({ v: 1, kind: 'aicenter-backup', app: 'x', exportedAt: '', vault: [], apikeys: [{}], prefs: {} }, 'replace', true)
  assert(prevEmpty.vaultAdded === 0 && prevEmpty.keysAdded === 0,
    '04：账号为空 + 仅空白 Key 的覆盖还原预览新增均为 0（页面据此阻止覆盖）')
  const ptext = rec.previewText({ vaultAdded: 0, vaultSkipped: 1, keysAdded: 0, keysSkipped: 1, prefsRestored: 2, prefsRemoved: 3, full: true }, 'replace')
  assert(ptext.includes('第三方 Key 与相关设置') && ptext.includes('移除设置 3'), '04：previewText 传入 full 后明确提示替换 Key 与设置')

  /* ============ 07：备份对象余额按快照展示、快照计数准确 ============ */
  await vault.importVaultItems([{
    id: 'bal1', provider: 'loomy', secret: 'session=1234567890',
    balance: { at: 1700000000000, amount: 75, unit: 'credit', status: 'ok' },
  }], 'replace', false)
  const sum1 = vault.balanceSummary()
  assert(sum1.credit.total === 0 && sum1.snap.total === 75 && sum1.credit.count === 0 && vault.vaultItems.value[0].balance.at === 1700000000000,
    '07：备份对象余额 status:ok/75 还原后归入快照（实时合计为 0，快照 75 且保留原时间）')
  const snapPrev1 = await vault.importVaultItems([{ id: 'bal2', provider: 'loomy', secret: 'session=9876543210', balance: 50 }], 'replace', true)
  const snapPrev2 = await vault.importVaultItems([{ id: 'bal3', provider: 'loomy', secret: 'session=5555555555', balance: 60 }], 'merge', true)
  assert(snapPrev1.snapshots === 1 && snapPrev2.snapshots === 1,
    '07：1 对 1 覆盖预览与合并预览的快照数均按本次实际条目统计（不再 slice 错位得 0）')

  /* ============ 08：还原后晚到的旧余额/签到响应不覆盖新数据 ============ */
  await vault.applyVaultItems([{
    id: 'same', provider: 'trae', nickname: 't', kind: 'token', secret: 'tok_abcdef123456',
    enabled: true, createdAt: Date.now(), creditBatches: [],
    balance: { at: Date.now() - 10000, amount: 20, unit: 'credit', status: 'ok' },
  }])
  let releaseProbe
  const probeGate = new Promise((r) => { releaseProbe = r })
  globalThis.__balanceProbeImpl = async () => { await probeGate; return { status: 'ok', amount: 88, unit: 'credit' } }
  const pBal = vault.refreshBalances(['same'])
  await sleep(20)
  await vault.importVaultItems([{ id: 'same', provider: 'trae', secret: 'tok_abcdef123456', balance: 20 }], 'replace', false)
  releaseProbe()
  const balRes = await pBal
  globalThis.__balanceProbeImpl = null
  assert(vault.vaultItems.value.find((x) => x.id === 'same').balance.amount === 20 && balRes.ok === 0,
    '08：余额请求在途时发生还原，晚到的旧值 88 被丢弃、不覆盖刚恢复的 20')

  let releaseCheckin
  const ckGate = new Promise((r) => { releaseCheckin = r })
  globalThis.__checkinImpl = async () => { await ckGate; return { status: 'success', message: '签到成功', points: '+10' } }
  const pCk = vault.runVaultCheckin('same')
  await sleep(20)
  await vault.importVaultItems([{ id: 'same', provider: 'trae', secret: 'tok_abcdef123456' }], 'replace', false)
  releaseCheckin()
  const ckOut = await pCk
  globalThis.__checkinImpl = null
  assert((vault.vaultItems.value.find((x) => x.id === 'same').creditBatches || []).length === 0 && ckOut.message.includes('未写入'),
    '08：签到在途时账号被还原替换，旧会话积分批次不写进新账号')

  /* ============ 12：同一空草稿反复合并不增加副本 ============ */
  await vault.applyVaultItems([])
  const d1a = await vault.importVaultItems([{ id: 'd1', provider: 'loomy', secret: '', note: '草稿1' }], 'merge', false)
  const d1b = await vault.importVaultItems([{ id: 'd1', provider: 'loomy', secret: '', note: '草稿1' }], 'merge', false)
  const d2a = await vault.importVaultItems([{ id: 'd2', provider: 'loomy', secret: '', note: '草稿2' }], 'merge', false)
  const draftsNow = vault.vaultItems.value
  assert(d1a.added === 1 && d1b.added === 0 && d1b.skipped === 1 && d2a.added === 1 && draftsNow.length === 2,
    '12：同 ID 空草稿重复合并被跳过（added=0, skipped=1），不同 ID 草稿仍分别保留')

  /* ============ 03 / 06 / 13：AddAccountPage 页面脚本实测 ============ */
  await vault.applyVaultItems([])
  const loginCalls = []
  const urlCalls = []
  let urlQueue = []
  let loginQueue = []
  globalThis.__capLogin = async (p, cb) => { loginCalls.push({ p, cb }); return loginQueue.shift() }
  globalThis.__capFromUrl = async (url, p, cb) => { urlCalls.push({ url, p, cb }); return urlQueue.shift() }

  const vmAdd = AddPage.setup({}, { expose() {} })
  vmAdd.providerId.value = 'trae'
  await nextTick()
  vmAdd.method.value = 'custom'
  vmAdd.customUrl.value = 'https://custom.example.com/login'
  await nextTick()

  urlQueue.push({ ok: true, reused: true, verified: true, fresh: false, cookie: 'session=111122223333', token: '', weak: false, domains: ['custom.example.com'] })
  await vmAdd.inAppLoginCustom()
  assert(!!vmAdd.pendingReuse.value && vmAdd.pendingReuse.value.via === 'custom' && vmAdd.pendingReuse.value.provider === 'trae',
    '03：自定义网址待确认卡绑定发起时的渠道与网址入口')
  vmAdd.providerId.value = 'loomy'
  await nextTick()
  await vmAdd.useReused()
  assert(vmAdd.pendingReuse.value === null && vault.vaultFor('loomy').length === 0,
    '03：切到另一渠道后确认卡立即作废，点击保存也不会写进新渠道')

  // 异步返回时渠道已变：结果丢弃
  vmAdd.providerId.value = 'trae'
  await nextTick()
  vmAdd.method.value = 'inapp'
  let resolveLogin
  loginQueue.push(new Promise((r) => { resolveLogin = r }))
  const pLogin = vmAdd.inAppLogin()
  await sleep(20)
  vmAdd.providerId.value = 'loomy'
  await nextTick()
  resolveLogin({ ok: true, reused: false, verified: true, fresh: true, cookie: 'session=444455556666', token: '', weak: false, domains: ['x'] })
  await pLogin
  assert(vault.vaultFor('loomy').length === 0 && vmAdd.pendingReuse.value === null,
    '03：登录异步返回前用户已切渠道，晚到的结果直接丢弃不入池')

  // #06 自定义卡重登走原自定义网址
  vmAdd.providerId.value = 'trae'
  await nextTick()
  vmAdd.method.value = 'custom'
  vmAdd.customUrl.value = 'https://custom.example.com/login'
  await nextTick()
  urlQueue.push({ ok: true, reused: true, verified: false, fresh: false, cookie: 'session=777788889999', token: '', weak: true, domains: ['custom.example.com'] })
  await vmAdd.inAppLoginCustom()
  loginCalls.length = 0
  urlCalls.length = 0
  urlQueue.push({ ok: true, reused: false, verified: true, fresh: true, cookie: 'session=new000111222', token: '', weak: false, domains: ['custom.example.com'] })
  await vmAdd.retryPendingReuse()
  assert(loginCalls.length === 0 && urlCalls.length === 1 && urlCalls[0].url === 'https://custom.example.com/login' && urlCalls[0].cb === true,
    '06：自定义网址待确认卡点重登仍走绑定的自定义地址清 Cookie 重登，不回预设登录页')

  // #13 能力文案与实际一致
  const neither = m.PROVIDERS.find((p) => !adapters.isCheckinProvider(p.id) && !adapters.hasBalanceProbe(p.id))
  vmAdd.providerId.value = neither.id
  await nextTick()
  await vmAdd.save('sk-plaintestkey123456', 'apiKey')
  const neitherMsg = vmAdd.infoMsg.value
  await vmAdd.save('session=888899990000', 'cookie', { mode: 'manual' })
  const manualMsg = vmAdd.infoMsg.value
  assert(neitherMsg.includes('暂不支持本机签到/查余额') && !neitherMsg.includes('可用于网关对话/查余额'),
    `13：不支持签到也不支持查余额的渠道（${neither.id}）不再提示「可用于网关对话/查余额」`)
  assert(manualMsg.includes('手动确认保存') && !manualMsg.includes('判定为已登录'),
    '13：手动确认保存文案如实标未完全核验，不再写「按页面判定为已登录」')

  /* ============ 11：BackupPage 清空输入后旧备份不可恢复 ============ */
  const validText = JSON.stringify({ kind: 'aicenter-backup', v: 1, app: 'AI聚合中心', exportedAt: '', vault: [{ id: 'x1', provider: 'loomy', secret: 'a=123456' }], apikeys: [], prefs: {} })
  globalThis.__analyzeImpl = null
  const vmBak = BackupPage.setup({}, { expose() {} })
  vmBak.importText.value = validText
  await sleep(30)
  vmBak.importText.value = ''
  await sleep(320)
  assert(vmBak.analysis.value === null && vmBak.canRestore.value === false,
    '11：粘贴备份后 220ms 内清空文本，稍后分析结果为空且恢复按钮不可用')

  // 慢请求晚返回不能覆盖新文本结果
  let releaseA
  globalThis.__analyzeImpl = async (text) => {
    if (text === validText) {
      await new Promise((r) => { releaseA = r })
      return { kind: 'full', payload: { vault: [], apikeys: [], prefs: {} }, label: 'A' }
    }
    return { kind: 'loose', label: 'B-loose', records: [{ provider: 'loomy', secret: 'b=123456' }] }
  }
  vmBak.importText.value = validText
  await sleep(260)
  const textB = JSON.stringify({ records: [{ provider: 'loomy', secret: 'b=123456' }] })
  vmBak.importText.value = textB
  await sleep(280)
  releaseA()
  await sleep(20)
  assert(vmBak.analysis.value?.label === 'B-loose', '11：异步分析按序号只接受最新一次结果，慢旧分析晚返回被忽略')
  vmBak.importText.value = textB + '\n  '
  // trim 后相等仍合法；改成真正不同文本则立即禁用恢复
  assert(vmBak.canRestore.value === true, '11：首尾空白差异不影响已识别文本')
  vmBak.importText.value = textB + 'x'
  const disabledImmediately = vmBak.canRestore.value === false
  await nextTick()
  assert(disabledImmediately && vmBak.analysis.value === null && vmBak.canRestore.value === false, '11：已识别后修改文本但未完成重新分析前恢复按钮立即禁用')

  /* ============ 05：换号清理无条件分支（Java 源码核对） ============ */
  const actJava = fs.readFileSync(path.join(PROJ, 'android/app/src/main/java/dev/aicenter/mobile/LoginCaptureActivity.java'), 'utf8')
  assert(!actJava.includes('clearBefore && !baselineSession.isEmpty()') && actJava.includes('if (clearBefore) {'),
    '05：用户显式换号 clearBefore=true 无条件走清 Cookie + 清本地存储分支（不再要求初始 Cookie 非空）')
} finally {
  fs.rmSync(TMP, { recursive: true, force: true })
}

console.log(`\n3.4.3 regression: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
