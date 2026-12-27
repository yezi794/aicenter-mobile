/**
 * 本地 Mock Hub：把 dist/ 当静态站点托管，同时实现 App 会调用的 RPC 方法。
 *
 * 用途：不想连真 Hub 也能把界面点一遍（截图、演示、改样式时用）。
 * 启动：node scripts/mock-hub.mjs [port]     默认 8327
 */
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../dist/', import.meta.url))
const PORT = Number(process.argv[2] || 8327)
const API_PATH = '/api/jet-hub'
const API_KEY = 'mock-key'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

const now = Date.now()
const day = (offset) => {
  const d = new Date(now - offset * 86_400_000)
  return d.toISOString().slice(0, 10)
}

/** 还在等用户授权完的账号（login.poll 见它没清就回 done:false）。 */
const PENDING = new Set()

const accounts = {
  codearts: [
    { id: 'acc-codearts-1', provider: 'codearts', nickname: '主号', enabled: true, credentialRef: 'c1', createdAt: now - 86_400_000 * 12, refreshable: true, accountName: 'caolibin' },
    { id: 'acc-codearts-2', provider: 'codearts', nickname: '备用', enabled: false, credentialRef: 'c2', createdAt: now - 86_400_000 * 3, refreshable: true },
  ],
  zcode: [
    { id: 'acc-zcode-1', provider: 'zcode', nickname: '智谱一号', enabled: true, credentialRef: 'c3', createdAt: now - 86_400_000 * 7, expiresAt: now + 86_400_000 * 20, refreshable: true, refreshError: '上次续期失败，5 分钟后重试' },
  ],
  modelscope: [
    { id: 'acc-ms-1', provider: 'modelscope', nickname: '魔搭', enabled: true, credentialRef: 'c4', createdAt: now - 86_400_000 * 30, refreshable: false, apiKeyMask: 'ms-****-9f2a' },
  ],
  doubao: [
    { id: 'acc-doubao-1', provider: 'doubao', nickname: '豆包', enabled: true, credentialRef: 'c5', createdAt: now - 86_400_000 * 2, expiresAt: 1e308, refreshable: true, hasSession: true },
  ],
}

const all = () => Object.values(accounts).flat()

const ledgerRow = (provider, model, input, output, cache) => ({
  provider,
  model,
  requests: 1,
  reportedRequests: 1,
  inputTokens: input,
  outputTokens: output,
  cacheReadTokens: cache,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: input + output + cache,
  errors: 0,
})

const channelOf = (provider) => (provider === 'doubao' || provider === 'modelscope' ? 'gateway' : 'direct')

function sumTotals(rows) {
  const t = { requests: 0, reportedRequests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0, errors: 0 }
  for (const r of rows) {
    for (const k of Object.keys(t)) t[k] += r[k] ?? 0
  }
  return t
}

const entries = [
  { ts: now - 60_000, channel: 'direct', provider: 'codearts', model: 'claude-sonnet-4', accountId: 'acc-codearts-1', usageReported: true, inputTokens: 8421, outputTokens: 1204, cacheReadTokens: 52000, cacheWriteTokens: 0, totalTokens: 61625 },
  { ts: now - 240_000, channel: 'gateway', provider: 'doubao', model: 'doubao-seed-1.6', usageReported: true, inputTokens: 3120, outputTokens: 820, cacheReadTokens: 0, totalTokens: 3940 },
  { ts: now - 900_000, channel: 'direct', provider: 'zcode', model: 'glm-4.6', usageReported: true, inputTokens: 1200, outputTokens: 640, cacheReadTokens: 0, totalTokens: 1840 },
  { ts: now - 2_400_000, channel: 'gateway', provider: 'modelscope', model: 'Qwen3-Coder-480B', usageReported: false, inputTokens: 0, outputTokens: 0 },
  { ts: now - 7_200_000, channel: 'direct', provider: 'codearts', model: 'claude-sonnet-4', accountId: 'acc-codearts-2', usageReported: true, inputTokens: 2044, outputTokens: 310, cacheReadTokens: 8000, totalTokens: 10354, error: 'rate limited' },
]

const providerRows = Object.values(
  entries.reduce((acc, e) => {
    const key = `${channelOf(e.provider)}/${e.provider}`
    const row = acc[key] ?? { provider: e.provider, ...ledgerRow(e.provider, e.model, 0, 0, 0) }
    row.requests = (row.requests ?? 0) + 1
    row.inputTokens += e.inputTokens ?? 0
    row.outputTokens += e.outputTokens ?? 0
    row.cacheReadTokens += e.cacheReadTokens ?? 0
    row.totalTokens += e.totalTokens ?? 0
    row.errors += e.error ? 1 : 0
    acc[key] = row
    return acc
  }, {}),
)

const channels = ['direct', 'gateway']
  .map((ch) => {
    const rows = providerRows.filter((r) => channelOf(r.provider) === ch)
    if (!rows.length) return null
    return { channel: ch, providers: rows, totals: sumTotals(rows) }
  })
  .filter(Boolean)

const snapshot = {
  channels,
  totals: sumTotals(providerRows),
  entries,
}

const history = Array.from({ length: 14 }, (_, i) => {
  const d = day(13 - i)
  const base = 40_000 + ((i * 7919) % 90_000)
  const rows = [ledgerRow('codearts', 'claude-sonnet-4', Math.round(base * 0.6), Math.round(base * 0.1), Math.round(base * 0.3))]
  return { day: d, channels: [{ channel: 'direct', providers: rows, totals: sumTotals(rows) }], totals: sumTotals(rows) }
})

const historyTotals = sumTotals(history.map((h) => h.totals))

const autoCheckin = { modelscope: true, zcode: false, doubao: true }
let usageAuto = { enabled: true, onlyOpenProviders: false, running: false, lastSlot: '08:00' }

const claimOutcomes = {
  codearts: [{ accountId: 'acc-codearts-1', nickname: '主号', outcome: { kind: 'claimed', credit: 50, unit: 'credit' } }],
  buddy: [{ accountId: 'acc-buddy-1', nickname: '腾讯一哥', outcome: { kind: 'already-claimed', message: '今天已经领过了' } }],
  zcode: [{ accountId: 'acc-zcode-1', nickname: '智谱一号', outcome: { kind: 'inactive', message: '今天没有可领的任务' } }],
  modelscope: [{ accountId: 'acc-ms-1', nickname: '魔搭', outcome: { kind: 'claimed', credit: 2000, unit: 'token' } }],
}

function claimResponse(provider) {
  const results = claimOutcomes[provider] ?? []
  const summary = { claimed: 0, totalCredit: 0, alreadyClaimed: 0, inactive: 0, failed: 0, coversToday: 0, totalByUnit: {} }
  for (const r of results) {
    const k = r.outcome.kind
    if (k === 'claimed') {
      summary.claimed += 1
      summary.totalCredit += r.outcome.credit ?? 0
      summary.totalByUnit[r.outcome.unit ?? 'credit'] = (summary.totalByUnit[r.outcome.unit ?? 'credit'] ?? 0) + (r.outcome.credit ?? 0)
    } else if (k === 'already-claimed') summary.alreadyClaimed += 1
    else if (k === 'inactive') summary.inactive += 1
    else summary.failed += 1
  }
  summary.coversToday = summary.claimed
  return { results, summary }
}

const checkinStatus = (provider) => ({
  accounts: (accounts[provider] ?? []).map((a) => ({
    accountId: a.id,
    nickname: a.nickname,
    status: {
      active: true,
      todayCheckedIn: provider !== 'zcode',
      streakDays: 4,
      dailyCredit: 50,
      todayCredit: provider === 'zcode' ? 0 : 50,
      totalCredits: 1250,
      activityName: '每日登录奖励',
      themeName: '冬日签到',
      endTime: '2027-01-31',
    },
  })),
})

const handlers = {
  'provider.status': ({ providers }) => {
    const ids = Array.isArray(providers) && providers.length ? providers : Object.keys(accounts)
    const statuses = {}
    for (const id of ids) {
      const list = accounts[id] ?? []
      statuses[id] = {
        models: { total: list.length ? 6 : 0, disabled: 0 },
        accounts: { total: list.length, enabled: list.filter((a) => a.enabled).length },
        closed: id === 'trae',
      }
    }
    return { statuses }
  },
  'account.list': ({ provider }) => ({ accounts: accounts[provider] ?? [] }),
  'account.update': ({ accountId, patch }) => {
    const a = all().find((x) => x.id === accountId)
    if (!a) throw Object.assign(new Error('账号不存在'), { code: 'not-found' })
    if (patch?.nickname !== undefined) a.nickname = patch.nickname
    if (patch?.enabled !== undefined) a.enabled = patch.enabled
    return { account: a }
  },
  'account.delete': ({ accountId }) => {
    for (const k of Object.keys(accounts)) accounts[k] = accounts[k].filter((a) => a.id !== accountId)
    return { deleted: true }
  },
  'account.refresh': () => ({ success: true }),
  'account.test': ({ accountId, modelId }) => ({ accountId, modelId: modelId ?? 'claude-sonnet-4', ok: true, message: '延迟 812 ms' }),
  'provider.setEnabled': ({ provider, enabled }) => ({ provider, enabled }),
  'credits.status': ({ provider }) => checkinStatus(provider),
  'credits.claimAll': ({ provider }) => claimResponse(provider),
  'usage.tokenLedger': () => ({ snapshot }),
  'usage.tokenLedgerHistory': () => ({ history, totals: historyTotals }),
  'usage.tokenLedgerDeleteDay': ({ day: d }) => {
    const i = history.findIndex((h) => h.day === d)
    if (i < 0) throw Object.assign(new Error(`${d} 没有记录`), { code: 'not-found' })
    history.splice(i, 1)
    return { day: d, deleted: true }
  },
  'usage.autoCheckin': (payload) => {
    if (payload && typeof payload.enabled === 'boolean') usageAuto = { ...usageAuto, ...payload }
    return { ...usageAuto }
  },
  'modelscope.autoCheckin': (payload) => {
    if (payload && typeof payload.enabled === 'boolean') autoCheckin.modelscope = payload.enabled
    return { enabled: autoCheckin.modelscope }
  },
  'zcode.autoCheckin': (payload) => {
    if (payload && typeof payload.enabled === 'boolean') autoCheckin.zcode = payload.enabled
    return { enabled: autoCheckin.zcode }
  },
  'doubao.autoCheckin': (payload) => {
    if (payload && typeof payload.enabled === 'boolean') autoCheckin.doubao = payload.enabled
    return { enabled: autoCheckin.doubao }
  },
  'backup.export': () => ({
    payload: { version: 3, exportedAt: new Date().toISOString(), accounts: all().map((a) => ({ ...a, credentialRef: undefined })), credentials: {}, models: {} },
    warnings: ['acc-zcode-1: 凭据读取失败，已跳过'],
  }),
  'backup.import': ({ payload, mode }) => ({
    credentialsImported: 4,
    accountsImported: mode === 'replace' ? 4 : 1,
    accountsSkipped: mode === 'replace' ? [] : ['acc-codearts-1'],
    skipped: ['cred-zcode-9'],
    expiredAccounts: 1,
    missingCredentialAccounts: 0,
    _mode: payload ? mode ?? 'replace' : 'replace',
  }),
  // 登录要真的「等」：只有提交过回调（或本来就是自动收口类的）才算完成，
  // 否则第三步会一闪而过，冒烟读不到页面上的说明。
  'login.poll': ({ accountId }) => (PENDING.has(accountId) ? { done: false } : { done: true, success: true }),
  'login.submitCallback': () => {
    PENDING.clear()
    return { status: 200 }
  },
  'account.submitCallback': () => {
    PENDING.clear()
    return { status: 200 }
  },
  'login.sendSms': () => ({ msgid: 'mock-msgid' }),
  'login.submitSms': () => ({ done: false }),
  'account.create': ({ provider, mode, cookie }) => {
    if (mode === 'cookie' && !String(cookie ?? '').trim()) {
      throw Object.assign(new Error('cookie 为空'), { code: 'bad-request' })
    }
    const id = `acc-${provider}-mock-${Math.random().toString(36).slice(2, 6)}`
    const list = (accounts[provider] ??= [])
    list.push({ id, provider, nickname: `mock ${provider}`, enabled: true, credentialRef: `c-${id}`, createdAt: Date.now(), refreshable: true })
    // 三种登录链接形态各造一个，好让冒烟把「粘回调 / 手机打不开 / 打开就行」三条分支都走一遍
    const LOOPBACK = {
      trae: 'https://www.trae.cn/authorize?auth_callback_url=http%3A%2F%2F127.0.0.1%3A9100%2Fauthorize&state=mock',
      codearts: 'https://auth.huaweicloud.com/oauth2/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A9100%2Foauth%2Fcallback&state=mock',
    }
    const LOCAL_PAGE = {
      raccoon: 'http://127.0.0.1:9100/raccoon/login',
      loomy: 'http://127.0.0.1:9100/loomy/qrcode',
    }
    const LINK = { buddy: 'https://auth.example.com/login?state=mock' }
    const loginUrl = LOOPBACK[provider] ?? LOCAL_PAGE[provider] ?? LINK[provider] ?? ''
    // 回环/本机页/开窗三类都要用户手动做完，所以都挂着等；没有链接的（窗口已在电脑开）直接算完成
    if (loginUrl) PENDING.add(id)
    return { accountId: id, loginUrl, loginMode: 'url' }
  },
  // 粘贴型渠道：mock 只校验字段非空，然后塞进对应渠道的账号列表
  'modelscope.addAccount': ({ apiKey }) => addPasted('modelscope', apiKey),
  'qiniu.addAccount': ({ apiKey }) => addPasted('qiniu', apiKey),
  'baizhi.addAccount': ({ apiKey }) => addPasted('baizhi', apiKey),
  'opencode.addAccount': ({ apiKey }) => addPasted('opencode', apiKey),
  'opencode.addAnonymous': () => addPasted('opencode', 'anonymous'),
  'monkeycode.addAccount': ({ apiKey }) => addPasted('monkeycode', apiKey),
  'monkeycodeintl.addAccount': ({ apiKey }) => addPasted('monkeycodeintl', apiKey),
  'today.addAccount': ({ cookie }) => addPasted('today', cookie),
  'todayintl.addAccount': ({ cookie }) => addPasted('todayintl', cookie),
}

function addPasted(provider, secret) {
  if (!String(secret ?? '').trim()) throw Object.assign(new Error(`${provider} 凭据为空`), { code: 'bad-request' })
  const id = `acc-${provider}-mock-${Math.random().toString(36).slice(2, 6)}`
  ;(accounts[provider] ??= []).push({ id, provider, nickname: `${provider} 粘贴`, enabled: true, credentialRef: `c-${id}`, createdAt: Date.now(), refreshable: false })
  return { accountId: id, ok: true }
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', ...headers })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}

async function handleRpc(req, res, raw) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type,authorization',
      'access-control-allow-methods': 'POST,OPTIONS',
    })
    res.end()
    return
  }
  const auth = req.headers.authorization ?? ''
  if (auth !== `Bearer ${API_KEY}` && auth !== 'Bearer mock') {
    send(res, 401, { type: 'error', error: { code: 'unauthorized', message: '密钥不对（mock 用 mock-key）' } })
    return
  }
  let env
  try {
    env = JSON.parse(raw)
  } catch {
    send(res, 400, { type: 'error', error: { code: 'bad-request', message: '不是合法 JSON' } })
    return
  }
  const method = env?.payload?.method
  const payload = env?.payload?.payload ?? {}
  const handler = handlers[method]
  const base = { type: 'server-response', rpcId: env?.rpcId }
  if (!handler) {
    send(res, 200, { ...base, result: { ok: false, error: { code: 'unsupported', message: `mock 没实现 ${method}` } } })
    return
  }
  try {
    send(res, 200, { ...base, result: { ok: true, value: handler(payload) } })
  } catch (e) {
    send(res, 200, { ...base, result: { ok: false, error: { code: e.code ?? 'error', message: e.message } } })
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  if (url.pathname === API_PATH || url.pathname === '/') {
    if (req.method === 'POST') {
      let raw = ''
      req.on('data', (c) => {
        raw += c
      })
      req.on('end', () => void handleRpc(req, res, raw))
      return
    }
  }

  let path = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '')
  if (path.endsWith('/')) path += 'index.html'
  let file = join(ROOT, path)
  try {
    const s = await stat(file)
    if (s.isDirectory()) file = join(file, 'index.html')
  } catch {
    file = join(ROOT, 'index.html') // SPA fallback
  }
  try {
    const buf = await readFile(file)
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' })
    res.end(buf)
  } catch {
    res.writeHead(404)
    res.end('not found')
  }
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`mock hub → http://127.0.0.1:${PORT}  (api ${API_PATH}, key ${API_KEY}, 静态目录 dist/)`)
})
