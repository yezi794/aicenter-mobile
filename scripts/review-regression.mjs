import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'

import { fileURLToPath } from 'node:url'
const PROJ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 内存版 Preferences（带延迟，专门用来暴露并发读写覆盖）
const store = new Map()
const prefMock = `
export const Preferences = {
  async get({key}) { await new Promise(r=>setTimeout(r, Math.random()*8+2)); return {value: store.has(key)?store.get(key):null} },
  async set({key,value}) { await new Promise(r=>setTimeout(r,2)); store.set(key,value) },
  async remove({key}) { store.delete(key) },
}
`
fs.writeFileSync(path.join(PROJ, 'scripts/.mock_prefs.mjs'), 'globalThis.__store = globalThis.__store || new Map();\n' + prefMock.replaceAll('store.', '__store.').replace('const store = new Map()',''))

const pluginMock = `
export function registerPlugin() { return new Proxy({}, { get: (_, k) => async () => ({ ok: false }) }) }
export const Capacitor = { isNativePlatform: () => false, getPlatform: () => 'web' }
export const CapacitorHttp = { async request() { return { status: 200, data: '{}' } } }
`
fs.writeFileSync(path.join(PROJ, 'scripts/.mock_cap.mjs'), pluginMock)

await build({
  stdin: {
    contents: `
      export * from './src/api/vault.ts'
      export * as ul from './src/api/usage-ledger.ts'
      export * as fin from './src/api/ac/finance.ts'
      export * as rec from './src/api/ac/recovery.ts'
    `,
    resolveDir: PROJ,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: path.join(PROJ, 'scripts/.reg_bundle.mjs'),
  plugins: [{
    name: 'mocks',
    setup(b) {
      b.onResolve({ filter: /^@capacitor\/preferences$/ }, () => ({ path: path.join(PROJ, 'scripts/.mock_prefs.mjs') }))
      b.onResolve({ filter: /^@capacitor\/core$/ }, () => ({ path: path.join(PROJ, 'scripts/.mock_cap.mjs') }))
      b.onResolve({ filter: /^@capacitor\// }, () => ({ path: path.join(PROJ, 'scripts/.mock_cap.mjs') }))
    },
  }],
  logLevel: 'error',
})

const m = await import(path.join(PROJ, 'scripts/.reg_bundle.mjs'))
const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exitCode = 1 } else console.log('PASS:', msg) }

// 1. 签到奖励解析
assert(m.pointsFromOutcome({status:'success', points:'+5 积分，连续7天', message:''}) === 0, '「+5 积分，连续7天」不误算 57')
assert(m.pointsFromOutcome({status:'already', points:'今日已签到，余额 100 积分', message:''}) === 0, '「已签到 余额100积分」不新增 100 积分')
assert(m.pointsFromOutcome({status:'success', points:'+10', message:''}) === 10, '「+10」正确解析为 10')
assert(m.pointsFromOutcome({status:'success', points:'+50积分', message:''}) === 50, '「+50积分」正确解析为 50')

// 2. 扣分后导出→导入，debits 和 id 保留，不重复扣分
const batch = { id: 'b1', amount: 100, createdAt: Date.now() - 86400000, expireAt: Date.now() + 86400000, source: '测试' }
let items = [{ id: 'acc_1', provider: 'trae', nickname: '测试', kind: 'cookie', secret: 'a=1', createdAt: Date.now(), creditBatches: [batch], debits: [] }]
const r1 = m.fin.debit(items, { accountId: 'acc_1', requestId: 'req-1', provider: 'trae', model: 'gpt', credits: 10, creditUnit: 'credit', at: Date.now() }, 'acc_1')
assert(r1.ok === true && r1.items[0].creditBatches[0].remaining === 90, '首次扣 10 后剩余 90')
items = r1.items
// 用 importVaultItems 在 replace 模式还原（先清空当前库）
const exported = JSON.parse(JSON.stringify(items))
await m.importVaultItems([{ id: 'different_acc', provider: 'trae', secret: 'other=2' }], 'replace')
const imp = await m.importVaultItems(exported, 'replace')
assert(imp.added === 1, 'replace 导入 1 个账号')
const restored = await m.loadVault()
const restoredItems = m.vaultItems.value
assert(restoredItems[0].id === 'acc_1', '恢复后账号原 ID 保留（acc_1）')
assert(Array.isArray(restoredItems[0].debits) && restoredItems[0].debits.length === 1, '恢复后 debits 扣分流水保留')
assert(restoredItems[0].creditBatches[0].remaining === 90, '恢复后批次剩余量保留 90')
const r2 = m.fin.debit(restoredItems, { accountId: 'acc_1', requestId: 'req-1', provider: 'trae', model: 'gpt', credits: 10, creditUnit: 'credit', at: Date.now() }, restoredItems[0].id)
assert(r2.ok === false && restoredItems[0].creditBatches[0].remaining === 90, '同一请求重复确认被拦截，余额仍为 90')

// 3. 账本并发追加 100 条不丢
const ul = m.ul
await ul.clearUsage()
await Promise.all(Array.from({ length: 100 }, (_, i) => ul.recordUsage({ source: 'chat', provider: 'trae', model: 'm', total: i + 1, at: Date.now() })))
const all = await ul.usageEntries()
assert(all.length === 100, `同时并发追加 100 条账本记录全部保存（实际 ${all.length}）`)
assert(new Set(all.map(r => r.rowId)).size === 100, '每条记录都有唯一 rowId')

// 4. 同毫秒两条只删一条
await ul.clearUsage()
await ul.recordUsage({ source: 'chat', provider: 'trae', model: 'm', total: 1, at: 12345 })
await ul.recordUsage({ source: 'chat', provider: 'trae', model: 'm', total: 2, at: 12345 })
const two = await ul.usageEntries()
await ul.deleteUsageRow(two[0].rowId)
const oneLeft = await ul.usageEntries()
assert(oneLeft.length === 1 && oneLeft[0].rowId === two[1].rowId, '同时间戳两条删除其中一条后保留另一条')

// 5. 清空账本后持久化里也是空
await ul.clearUsage()
await ul.reloadUsageLedger()
assert((await ul.usageEntries()).length === 0, '清空账本后重读盘仍为空')

// 6. 旧 gateway + App 对话 记录归一化为 chat
globalThis.__store.set('aicenter.usage.ledger', JSON.stringify([{ at: 1, source: 'gateway', provider: 'trae', account: 'App 对话', model: 'm', prompt: 1, completion: 1, total: 2, credits: null }]))
await ul.reloadUsageLedger()
const mig = await ul.usageEntries()
assert(mig[0].source === 'chat' && typeof mig[0].rowId === 'string', '旧 App 对话 gateway 记录自动迁移为 chat 并补 rowId')

// 7. recovery：11 键新标记回滚 + 9 键旧标记兼容
const prefsData = new Map()
const prefs = {
  get: async ({key}) => ({ value: prefsData.has(key) ? prefsData.get(key) : null }),
  set: async ({key, value}) => { prefsData.set(key, value) },
  remove: async ({key}) => { prefsData.delete(key) },
}
const seal = async (s) => 'ENC:' + Buffer.from(s).toString('base64')
const open = async (s) => { if (!s.startsWith('ENC:')) throw new Error('bad seal'); return Buffer.from(s.slice(4), 'base64').toString() }

prefsData.set('vault.items', 'ORIGINAL_VAULT')
prefsData.set('aicenter.usage.ledger', 'ORIGINAL_LEDGER')
try {
  await m.rec.transaction({
    prefs, seal, open,
    apply: async () => {
      await prefs.set({ key: 'vault.items', value: 'CORRUPT_HALF' })
      await prefs.set({ key: 'aicenter.usage.ledger', value: 'CORRUPT_LEDGER' })
      throw new Error('模拟进程崩溃')
    },
  })
  assert(false, '事务应抛错')
} catch (e) {
  assert(String(e.message).includes('回滚'), '事务失败自动回滚并报已回滚（实际：' + e.message + '）')
}
assert(prefsData.get('vault.items') === 'ORIGINAL_VAULT' && prefsData.get('aicenter.usage.ledger') === 'ORIGINAL_LEDGER' && !prefsData.has('aicenter.restore.pending.v1'), '回滚后保险箱与账本均恢复原值且保护标记清除')

// 手工写一个「崩在回滚中途」的新格式标记（改 apply 失败后直接写坏，模拟未执行回滚）
prefsData.set('vault.items', 'VAULT_BEFORE_CRASH')
const snapRows = await Promise.all(m.rec.fields.map(k => prefs.get({ key: k }).then(r => r.value)))
await prefs.set({ key: 'aicenter.restore.pending.v1', value: await seal(JSON.stringify({ v: 2, keys: m.rec.fields, rows: snapRows })) })
prefsData.set('vault.items', 'HALF_WRITTEN')
const okRecover = await m.rec.recover(prefs, open)
assert(okRecover === true && prefsData.get('vault.items') === 'VAULT_BEFORE_CRASH' && !prefsData.has('aicenter.restore.pending.v1'), '启动 recover 把中断的半成品回滚回原值')

// 旧版 v1 9键标记
const legacyRows = m.rec.LEGACY_FIELDS.map(() => 'LEGACY_VAL')
await prefs.set({ key: 'aicenter.restore.pending.v1', value: await seal(JSON.stringify({ v: 1, rows: legacyRows })) })
const okLegacy = await m.rec.recover(prefs, open)
assert(okLegacy === true && prefsData.get('vault.items') === 'LEGACY_VAL', '旧版 9 键 v1 保护标记仍能正常回滚')

for (const f of ['.mock_prefs.mjs', '.mock_cap.mjs', '.reg_bundle.mjs']) {
  fs.rmSync(path.join(PROJ, 'scripts', f), { force: true })
}
console.log('ALL REGRESSION CHECKS DONE')
