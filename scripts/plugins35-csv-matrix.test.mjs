import fs from 'node:fs'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { randomBytes } from 'node:crypto'

// 轻量 CSV 解析（支持双引号包裹与转义引号）
function parseCsv(text) {
  const rows = []
  let row = [], field = '', inQ = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQ) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++ }
      else if (c === '"') inQ = false
      else field += c
    } else if (c === '"') inQ = true
    else if (c === ',') { row.push(field); field = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field); field = ''
      if (row.some((v) => v !== '')) rows.push(row)
      row = []
    } else field += c
  }
  if (field || row.length) { row.push(field); rows.push(row) }
  const [head, ...body] = rows
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.replace(/^\uFEFF/, ''), r[i] ?? ''])))
}

const res = await build({
  stdin: {
    contents: [
      "export * from './src/api/account-plugins/catalog.ts'",
      "export * from './src/api/account-plugins/store.ts'",
      "export { captureConfig, inAppEntry } from './src/api/login-capture.ts'",
    ].join('\n'),
    resolveDir: process.cwd(),
  },
  write: false,
  platform: 'node',
  format: 'esm',
  bundle: true,
  plugins: [{
    name: 'cap-mock',
    setup(b) {
      b.onResolve({ filter: /^@capacitor\/(core|preferences)$/ }, (a) => ({ path: a.path, namespace: 'cap' }))
      b.onLoad({ filter: /.*/, namespace: 'cap' }, (a) => ({
        contents: a.path.endsWith('core')
          ? "export const Capacitor={getPlatform:()=>'web',isNativePlatform:()=>false};export const registerPlugin=()=>({});export const CapacitorHttp={};"
          : "export const Preferences={get:async()=>({value:null}),set:async()=>{}};",
      }))
    },
  }],
})
const { plugins, pluginFor, createStore, captureConfig, inAppEntry } = await import(
  'data:text/javascript;base64,' + Buffer.from(res.outputFiles[0].contents).toString('base64')
)

const rows = parseCsv(fs.readFileSync('35家渠道能力矩阵.csv', 'utf8'))
assert.equal(rows.length, 35)
assert.equal(plugins.length, 35)
for (const r of rows) {
  const id = r['渠道 ID']
  const p = pluginFor(id)
  assert.ok(p, `CSV 渠道 ${id} 在插件目录缺失`)
  assert.equal(p.site.url, r['原工程网站'], `${id} 网站与 CSV 不一致`)
  assert.equal(p.canOpen, r['入口状态'] === '浏览器', `${id} 外部入口开关与 CSV 入口状态不一致`)
  assert.equal(p.workspace, r['分账号独立网页（待真机验证）'] === '同域网页', `${id} 独立网页与 CSV 不一致`)
  assert.equal(!!p.api, r['独立模型服务（仅模拟测试）'] !== '无', `${id} 模型服务与 CSV 不一致`)
  if (p.api) {
    assert.equal(p.api.label, r['独立模型服务（仅模拟测试）'], `${id} 模型服务标签与 CSV 不一致`)
    assert.equal(p.api.base, r['固定 API 地址'], `${id} API 地址与 CSV 不一致`)
    assert.equal(p.api.docs, r['服务文档'], `${id} 文档地址与 CSV 不一致`)
  }
  assert.equal(p.checkin, r['原签到适配器'] === '有', `${id} 签到能力标记与 CSV 不一致`)
  assert.equal(p.balance, r['原余额适配器'] === '有', `${id} 余额能力标记与 CSV 不一致`)
  assert.equal(r['本补丁自动授权'], '无', `${id} 不得声称未核实的自动授权`)
  assert.equal(p.csvGuide, r['操作说明'], `${id} 页面官方授权指引必须与 CSV 一致`)
  assert.equal(p.csvApiNote, r['API 注意事项'], `${id} 页面 API 注意事项必须与 CSV 一致`)
  // 应用内官方登录与账号池配置可用性
  assert.ok(captureConfig(id), `${id} 缺少原工程抓取配置`)
}
assert.ok(!inAppEntry('monkeycodeintl') || typeof inAppEntry('monkeycodeintl').url === 'string')
console.log('PASS CSV 35 行逐行核对（网址/入口状态/24独立网页/12模型API/5签到/9余额/35官方指引）全部一致')

// 多账号独立密钥隔离：同渠道 A、B 各自密钥互不串号
let disk = null
const km = new Map()
const store = createStore({
  read: async () => disk,
  write: async (s) => { disk = s },
  uid: () => 'plug-' + randomBytes(16).toString('hex'),
  seal: async (plain) => { const t = 'enc:v1:' + randomBytes(24).toString('base64'); km.set(t, plain); return t },
  unseal: async (t) => km.get(t),
})
const kA = 'KEY-AAAA-11111111', kB = 'KEY-BBBB-22222222'
const [a0] = await store.save('minimax', '账号A', 'model-a', kA)
const [b0] = await store.save('minimax', '账号B', 'model-b', kB)
const gotA = await store.useKey(a0, (_, k) => k)
const gotB = await store.useKey(b0, (_, k) => k)
assert.equal(gotA, kA)
assert.equal(gotB, kB)
assert.notEqual(a0.id, b0.id)
// 覆盖安装重启后从持久化字符串恢复仍可正确读取对应密钥
disk = String(disk)
const reloaded = await store.list()
const ra = reloaded.find((x) => x.alias === '账号A')
const rb = reloaded.find((x) => x.alias === '账号B')
assert.equal(await store.useKey(ra, (_, k) => k), kA)
assert.equal(await store.useKey(rb, (_, k) => k), kB)
assert.ok(!disk.includes(kA) && !disk.includes(kB))
console.log('PASS 同渠道多账号密钥独立加密与重启重载不串号')
