import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import { build } from 'esbuild'
import { randomBytes } from 'node:crypto'
const result = await build({
  stdin: {
    contents: [
      "export * from './src/api/account-plugins/catalog.ts'",
      "export * from './src/api/account-plugins/client.ts'",
      "export * from './src/api/account-plugins/store.ts'",
    ].join('\n'),
    resolveDir: process.cwd(),
  },
  write: false,
  platform: 'node',
  format: 'esm',
  bundle: true,
})
const { pluginFor, plugins, askOnce, createStore, readUsage } = await import(
  'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64')
)
const java = 'android/app/src/main/java/dev/aicenter/mobile/'
const file = (name) => fs.readFileSync(java + name + '.java', 'utf8')
assert.equal(plugins.length, 35)
assert.equal(new Set(plugins.map((p) => p.id)).size, 35)
assert.equal(pluginFor('__proto__'), undefined)
assert.equal(plugins.filter((p) => p.checkin).length, 5)
assert.equal(plugins.filter((p) => p.balance).length, 9)
assert.equal(plugins.filter((p) => p.workspace).length, 24)
assert.equal(plugins.filter((p) => p.canOpen).length, 34)
assert.equal(plugins.filter((p) => p.api).length, 12)
assert.equal(pluginFor('monkeycodeintl').canOpen, false)
assert.equal((file('SpaceSites').match(/case "/g) || []).length, 24)
const activity = file('AccountSpaceActivity')
assert.ok(
  activity.indexOf('WebViewCompat.setProfile(') > 0 &&
    activity.indexOf('WebViewCompat.setProfile(') < activity.indexOf('web.loadUrl('),
)
assert.doesNotMatch(activity, /addJavascriptInterface|getCookie|evaluateJavascript|onReceivedSslError/)
assert.match(activity, /host\.equalsIgnoreCase\(uri\.getHost\(\)\)/)
assert.match(file('AccountSpaces'), /MULTI_PROFILE/)
assert.match(file('AccountSpaces'), /deleteProfile\(name\)/)
assert.match(
  fs.readFileSync('android/app/src/main/AndroidManifest.xml', 'utf8'),
  /android:name="\.AccountSpaceActivity" android:exported="false"/,
)
let disk = null
const keys = new Map()
const uid = () => 'plug-' + randomBytes(16).toString('hex')
const store = createStore({
  read: async () => disk,
  write: async (raw) => {
    disk = raw
  },
  uid,
  seal: async (value) => {
    const token = 'enc:v1:' + randomBytes(32).toString('base64')
    keys.set(token, value)
    return token
  },
  unseal: async (token) => keys.get(token),
})
const dummy = 'example-ONLY-1234'
const complete = {
  choices: [{ message: { content: '回答' } }],
  usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
}
const requests = new Set()
for (const p of plugins) {
  assert.equal(new URL(p.site.url).protocol, 'https:')
  if (p.workspace) assert.ok(file('SpaceSites').includes('case "' + p.id + '": return "' + p.site.url + '";'))
  const [a] = await store.save(p.id, '工作', '', '')
  assert.ok(!a.hasKey)
  await assert.rejects(store.useKey(a, () => assert.fail()))
  if (!p.api) {
    await assert.rejects(store.save(p.id, '不应存在', 'demo', dummy))
    continue
  }
  const model = p.id === 'cline' ? 'cline-pass/example' : 'sample'
  const [b] = await store.save(p.id, '工作', model, dummy, a)
  assert.equal(a.id, b.id)
  assert.ok(!disk.includes(dummy) && !JSON.stringify(b).includes('enc:v1:'))
  const logs = []
  const response = await store.useKey(b, (acct, key) =>
    askOnce(
      acct,
      key,
      'hello',
      async (o) => {
        assert.equal(o.url, p.api.base + '/chat/completions')
        assert.equal(o.disableRedirects, true)
        assert.equal(o.method, 'POST')
        assert.equal(o.headers.Authorization, 'Bearer ' + dummy)
        assert.equal(o.headers['X-Response-Format'], p.id === 'cline' ? 'openai' : undefined)
        assert.equal(o.data.model, model)
        assert.ok(!JSON.stringify(o.data).includes(dummy))
        requests.add(o.url)
        return { status: 200, data: complete }
      },
      async (r) => logs.push(r),
    ),
  )
  assert.ok(response.ok && response.saved)
  assert.equal(logs.length, 1)
  assert.equal(logs[0].total, 7)
  assert.equal(logs[0].credits, null)
  assert.equal(logs[0].accountId, b.id)
  assert.equal(logs[0].provider, 'api/' + p.id)
}
assert.equal(requests.size, 12)
assert.equal((await store.list()).length, 35)
console.log('PASS 35 profiles, 34 external entries, 24 isolated site mappings, 12 mock API transports')
let a = (await store.list()).find((x) => x.provider === 'minimax')
await assert.rejects(store.save('minimaxintl', '迁移', 'x', '', a))
await assert.rejects(store.save('minimax', '其他', 'x', 'abc\nxyz123'))
await assert.rejects(store.save('minimax', '工作', '', ''))
await assert.rejects(store.save('minimax', 'sk-not-a-label', '', ''))
await Promise.all(['分支一', '分支二'].map((alias) => store.save('minimax', alias, '', '')))
assert.equal((await store.list()).length, 37)
const saved = disk
const swapped = JSON.parse(saved)
swapped.find((x) => x.id === a.id).sealed = swapped.find((x) => x.provider === 'minimaxintl').sealed
disk = JSON.stringify(swapped)
await assert.rejects(
  store.useKey(a, async () => assert.fail()),
  /无法解密/,
)
disk = '[{}]'
await assert.rejects(store.save('qoder', 'xx', '', ''))
assert.equal(disk, '[{}]')
disk = saved
const [updated] = await store.save('minimax', '新别名', 'demo', '', a)
await assert.rejects(store.change(a, 'remove'))
await store.change(updated, 'toggle')
const off = (await store.list()).find((x) => x.id === a.id)
await assert.rejects(store.useKey(off, async () => assert.fail()))
await store.change(off, 'toggle')
a = (await store.list()).find((x) => x.id === a.id)
await store.useKey(a, async (_, k) => assert.equal(k, dummy))
for (const status of [301, 307, 401, 403, 429, 500, 200]) {
  const logs = []
  const r = await askOnce(
    a,
    dummy,
    'hello',
    async () => ({ status, data: { error: { message: dummy } } }),
    async (row) => logs.push(row),
  )
  assert.ok(!r.ok && !JSON.stringify(r).includes(dummy))
  assert.equal(logs.length, 1)
  assert.equal(logs[0].failed, true)
  assert.equal(logs[0].usageKnown, false)
}
const err = await askOnce(
  a,
  dummy,
  'hello',
  async () => {
    throw Error(dummy)
  },
  async () => {},
)
assert.ok(!JSON.stringify(err).includes(dummy) && !err.ok)
const answer = await askOnce(
  a,
  dummy,
  'hello',
  async () => ({ status: 200, data: JSON.stringify(complete) }),
  async () => {
    throw Error()
  },
)
assert.ok(answer.ok && !answer.saved)
assert.equal(readUsage({ total_tokens: 1 }).usageKnown, false)
assert.equal(readUsage({ prompt_tokens: 0, completion_tokens: 0 }).usageKnown, true)
assert.equal(readUsage({ prompt_tokens: 2, completion_tokens: 3, total_tokens: 4 }).usageKnown, false)
assert.equal(readUsage({ prompt_tokens: -1, completion_tokens: 3 }).usageKnown, false)
await store.change(a, 'forget')
const cleared = (await store.list()).find((x) => x.id === a.id)
assert.equal(cleared.hasKey, false)
await store.change(cleared, 'remove')
assert.ok(!(await store.list()).some((x) => x.id === a.id))
console.log(
  'PASS concurrent writes, revision, isolation, disabled, damaged storage, redaction, unknown usage, deletion',
)
