import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { createRequire } from 'node:module'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loomy-e2e-'))
const entry = `
export * as adapters from './src/api/checkin/adapters.ts'
export * as vault from './src/api/vault.ts'
export * as ls from './src/api/loomy-status.ts'
export { default as AddPage } from './src/pages/AddAccountPage.vue'
export { nextTick, ref } from 'vue'
`
const entryPath = path.join(process.cwd(), `.loomy-e2e-entry-${Date.now()}.ts`)
fs.writeFileSync(entryPath, entry)
const store = new Map()
globalThis.__store = store
globalThis.__httpImpl = async () => ({ status: 200, text: '{}' })

const outfile = path.join(tmp, 'bundle.mjs')
try {
  await build({
    entryPoints: [entryPath],
    bundle: true,
    outfile,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    plugins: [{
      name: 'mocks',
      setup(b) {
        b.onResolve({ filter: /\.vue$/ }, (a) => {
          if (!a.path.endsWith('.vue')) return null
          const full = path.resolve(a.resolveDir, a.path)
          return { path: full }
        })
        b.onLoad({ filter: /\.vue$/ }, async (a) => {
          const { parse, compileScript } = await import('@vue/compiler-sfc')
          const src = fs.readFileSync(a.path, 'utf8')
          const { descriptor } = parse(src, { filename: a.path })
          const s = compileScript(descriptor, { id: 'test' + Math.random().toString(36).slice(2) })
          return { contents: s.content, loader: 'ts' }
        })
        b.onResolve({ filter: /^@capacitor\/preferences$/ }, () => ({ path: 'prefs', namespace: 'mock' }))
        b.onResolve({ filter: /^@capacitor\/core$/ }, () => ({ path: 'core', namespace: 'mock' }))
        b.onResolve({ filter: /^@capacitor\/(browser|clipboard|app|filesystem)$/ }, (a) => ({ path: a.path, namespace: 'mock' }))
        b.onResolve({ filter: /^vue-router$/ }, () => ({ path: 'vr', namespace: 'mock' }))
        b.onResolve({ filter: /login-capture$/ }, (a) => a.path.endsWith('login-capture') || a.path.endsWith('login-capture.ts') ? { path: 'lc', namespace: 'mock' } : null)
        b.onResolve({ filter: /native-secret$/ }, (a) => a.path.endsWith('native-secret') ? { path: 'ns', namespace: 'mock' } : null)
        b.onLoad({ filter: /.*/, namespace: 'mock' }, (a) => {
          if (a.path === 'prefs') return { contents: `export const Preferences={get:async({key})=>({value:globalThis.__store.get(key)??null}),set:async({key,value})=>{globalThis.__store.set(key,value)},remove:async({key})=>{globalThis.__store.delete(key)}};` }
          if (a.path === 'core') return { contents: `export const Capacitor={getPlatform:()=>'web',isNativePlatform:()=>false,Plugins:{}};export const CapacitorHttp={request:async(o)=>globalThis.__httpImpl(o)};export const registerPlugin=(n)=>new Proxy({},{get:(_,k)=>async()=>{}});` }
          if (a.path === 'lc') return { contents: `export const captureLogin=async()=>({cookie:'session=loomy-abc-12345',token:'tok123',verified:true,manualConfirmed:false,reused:false});export const captureSecret=()=>({});export const captureFromUrl=(u)=>({url:u,provider:'loomy'});export const captureConfig=()=>({required:[]});export const inAppEntry=(id)=>({url:'https://loomy.xunfei.cn/',exact:true});` }
          if (a.path === 'ns') return { contents: `export const VaultNative=null;` }
          if (a.path === 'vr') return { contents: `export const useRoute=()=>globalThis.__route||{query:{}};export const useRouter=()=>({push:()=>{},replace:()=>{}});` }
          return { contents: `export const Browser={open:async()=>{}};export const Clipboard={read:async()=>({value:''})};export const App={addListener:()=>()=>{}};` }
        })
      },
    }],
  })

  const m = await import('file://' + outfile)
  const { adapters, vault, ls, AddPage } = m
  const httpLog = []
  let nextResp = { status: 200, data: JSON.stringify({ code: '000000', data: { balance: '13,693', dailyBalance: 0, records: [{ amount: 2307 }], total: 7 } }) }
  globalThis.__httpImpl = async (o) => { httpLog.push(o.url); return typeof nextResp === 'function' ? nextResp(o) : nextResp }

  // T1: 录屏真实字段样例解析
  const r1 = await adapters.probeLocalBalance('loomy', { cookie: 'session=loomy-abc-12345', token: 'tok123' })
  assert.equal(r1.status, 'ok')
  assert.equal(r1.amount, 13693)
  assert.equal(r1.parts.longTerm, 13693)
  assert.equal(r1.parts.today, 0)
  console.log('PASS: T1 录屏样例（长期 13,693 · 今日 0，流水 total=7 不冒充余额）解析正确')

  // T2: 只有记录数/消费流水、缺分项、冲突、401 均不返回 ok
  for (const bad of [{ total: 13693 }, { availablePoints: 13693 }, { balance: 13693 }]) {
    nextResp = { status: 200, data: JSON.stringify({ code: 0, data: bad }) }
    const r = await adapters.probeLocalBalance('loomy', { cookie: 'session=abc' })
    assert.equal(r.status, 'unknown', JSON.stringify(bad) + ' 不应判 ok')
    assert.equal(r.amount, undefined)
  }
  nextResp = { status: 401, data: '{"data":{"balance":999}}' }
  const r401 = await adapters.probeLocalBalance('loomy', { cookie: 'session=abc' })
  assert.equal(r401.status, 'fail')
  console.log('PASS: T2 流水记录数/字段缺项/401 均不虚报余额')

  // T3: 入库 + refreshBalances 持久化 + loomyDetail
  nextResp = { status: 200, data: JSON.stringify({ code: '000000', data: { balance: '13,693', dailyBalance: 0 } }) }
  await vault.applyVaultItems([{ id: 'loom1', provider: 'loomy', kind: 'cookie', secret: 'session=loomy-abc-12345', nickname: '主号', enabled: true }])
  const out = await vault.refreshBalances(['loom1'])
  assert.equal(out.ok, 1)
  const storeVals = [...globalThis.__store.values()].map(v => { try { return JSON.parse(v) } catch { return null } }).filter(v => v && Array.isArray(v.items))
  const persisted = storeVals[0].items
  const savedRow = persisted.find((x) => x.id === 'loom1')
  assert.equal(savedRow.balance.loomyChecked, true)
  assert.equal(savedRow.balance.parts.longTerm, 13693)
  assert.equal(savedRow.balance.raw, undefined)
  const d1 = ls.loomyDetail(vault.vaultItems.value.find((x) => x.id === 'loom1'))
  assert.ok(d1.includes('长期积分 13,693') && d1.includes('今日可用积分 0'), d1)
  console.log('PASS: T3 余额与分项持久化（不落盘原始响应），loomyDetail 展示分项正确:', d1)

  // T4: 同账号并发单飞 + 慢旧响应不覆盖快新响应
  httpLog.length = 0
  let resolveFirst
  let callN = 0
  nextResp = () => {
    callN++
    if (callN === 1) return new Promise((res) => { resolveFirst = () => res({ status: 200, data: JSON.stringify({ code: 0, data: { balance: 10, dailyBalance: 0 } }) }) })
    return { status: 200, data: JSON.stringify({ code: 0, data: { balance: 20000, dailyBalance: 0 } }) }
  }
  // checkLoomy 单飞：同 id 并发只发一次 HTTP
  const pA = ls.checkLoomy('loom1')
  const pB = ls.checkLoomy('loom1')
  assert.equal(pA, pB)
  assert.equal(ls.checking('loom1'), true)
  while (!resolveFirst) await new Promise(r => setTimeout(r, 5))
  resolveFirst()
  const msg = await pA
  assert.equal(msg, '')
  assert.equal(httpLog.length, 1)
  assert.equal(ls.checking('loom1'), false)
  // refreshBalances 直接并发两轮，第二次结果覆盖第一轮慢结果
  callN = 0
  let slowResolve
  nextResp = () => {
    callN++
    if (callN === 1) return new Promise((res) => { slowResolve = () => res({ status: 200, data: JSON.stringify({ code: 0, data: { balance: 11111, dailyBalance: 0 } }) }) })
    return { status: 200, data: JSON.stringify({ code: 0, data: { balance: 22222, dailyBalance: 0 } }) }
  }
  const oldRun = vault.refreshBalances(['loom1'])
  while (!slowResolve) await new Promise(r => setTimeout(r, 5))
  const newRun = await vault.refreshBalances(['loom1'])
  assert.equal(newRun.ok, 1)
  slowResolve()
  await oldRun
  const finalAmt = vault.vaultItems.value.find((x) => x.id === 'loom1').balance.amount
  assert.equal(finalAmt, 22222)
  console.log('PASS: T4 同账号单飞只发一次请求，旧慢响应不覆盖新结果（最终 22,222）')

  // T5: 停用 Loomy 不查询
  const target = vault.vaultItems.value.find((x) => x.id === 'loom1')
  await vault.applyVaultItems([{ ...target, enabled: false }])
  httpLog.length = 0
  const stopMsg = await ls.checkLoomy('loom1')
  assert.ok(stopMsg.includes('已停用') && httpLog.length === 0)
  console.log('PASS: T5 停用账号点击查询不发起请求并如实提示')

  // T6: AddAccountPage 保存 Loomy 触发回执，切渠道清空回执
  const routeObj = { query: { provider: 'loomy', method: 'inapp' } }
  globalThis.__route = routeObj
  // 单独挂载 AddPage（route 已在 AddPage 内 useRoute，走 vue-router mock）
  const Comp = AddPage
  const r = Comp.setup({}, { expose() {}, attrs: {}, slots: {}, emit() {} })
  const vm = r
  // 切渠道后带着旧 expectedProvider 保存 → 拦截防串写
  vm.providerId.value = 'deepseek'
  const cross = await vm.save('sess-' + 'A'.repeat(40), undefined, { mode: 'auto', expectedProvider: 'loomy' })
  assert.equal(cross, false)
  assert.equal(vm.receipt.value, null)

  vm.providerId.value = 'loomy'
  const okSave = await vm.save('sess-' + 'B'.repeat(40), undefined, { mode: 'auto', expectedProvider: 'loomy' })
  assert.equal(okSave, true)
  assert.ok(vm.receipt.value && vm.receipt.value.auto === true && typeof vm.receipt.value.id === 'string')
  console.log('PASS: T6 AddAccount 保存 Loomy 自动弹回执，切渠道 expectedProvider 不一致拦截串写')
} finally {
  globalThis.__route = undefined
  delete globalThis.__route
}

