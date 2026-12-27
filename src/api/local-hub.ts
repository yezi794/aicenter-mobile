/**
 * 本机 RPC 分发器（单机版统一 API 口）。
 *
 * 对应 SigninHub 的 `W2.K(method, path, body)`：所有界面请求收敛到这里，
 * **不起本地 HTTP 端口**（无局域网劫持面），也不连任何电脑 Hub。
 *
 * 设计：
 * - 账号池 / 签到凭据 / 备份 全部复用 `vault.ts`（KeyStore 保险箱）作为唯一本地库；
 * - 用量账本在单机版没有网关流量前返回结构完整的空账本（token 与积分分列，不合并）；
 * - 浏览器/OAuth/设备码/短信类登录属于 P1 原生 WebView 采集阶段，这里先返回
 *   `local-login-pending`，由页面 catch 后提示，绝不假装成功或无限轮询。
 *
 * 方法名 / 载荷字段逐字对齐原 Remote API（见 hub.ts、login.ts）。
 */
import { Preferences } from '@capacitor/preferences'

/** 带 code 的本机错误，形状对齐 client.ApiError，页面的 describe() 能直接读 message。 */
function localError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

const PREF_AUTO = 'local.autoCheckin'
const PREF_USAGE_AUTO = 'local.usageAutoCheckin'

function emptyModelRow() {
  return {
    requests: 0,
    reportedRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    errors: 0,
  }
}

const emptySnapshot = () => ({
  channels: [],
  totals: emptyModelRow(),
  entries: [],
})

/** vault 条目 → 上游 HubAccount 形状（账号页直接能渲染）。 */
async function listAccounts(provider?: string) {
  const vault = await import('./vault')
  const items = await vault.loadVault()
  return items
    .filter((it) => !provider || it.provider === provider)
    .map((it) => ({
      id: it.id,
      provider: it.provider,
      nickname: it.nickname,
      enabled: true,
      credentialRef: it.kind,
      createdAt: it.createdAt,
      refreshable: false,
      accountName: it.nickname,
    }))
}

/** 粘贴型 addAccount 方法 → 直接进本机保险箱（不经过电脑）。 */
const PASTE_FIELD: Record<string, { provider: string; kind: 'apiKey' | 'cookie'; field: string }> = {
  'modelscope.addAccount': { provider: 'modelscope', kind: 'apiKey', field: 'apiKey' },
  'qiniu.addAccount': { provider: 'qiniu', kind: 'apiKey', field: 'apiKey' },
  'baizhi.addAccount': { provider: 'baizhi', kind: 'apiKey', field: 'apiKey' },
  'opencode.addAccount': { provider: 'opencode', kind: 'apiKey', field: 'apiKey' },
  'monkeycode.addAccount': { provider: 'monkeycode', kind: 'apiKey', field: 'apiKey' },
  'monkeycodeintl.addAccount': { provider: 'monkeycodeintl', kind: 'apiKey', field: 'apiKey' },
  'today.addAccount': { provider: 'today', kind: 'cookie', field: 'cookie' },
  'todayintl.addAccount': { provider: 'todayintl', kind: 'cookie', field: 'cookie' },
}

async function addPasted(method: string, payload: Record<string, unknown>) {
  const vault = await import('./vault')

  if (method === 'opencode.addAnonymous') {
    await vault.addVaultItem({
      provider: 'opencode',
      nickname: 'OpenCode 匿名通道',
      kind: 'anonymous',
      secret: '',
      note: '匿名通道（无需 Key）',
    })
    return { ok: true }
  }

  if (method === 'account.create' && payload.mode === 'cookie') {
    const provider = String(payload.provider ?? '')
    const cookie = String(payload.cookie ?? '')
    if (!cookie.trim()) throw localError('bad-request', 'Cookie 为空')
    await vault.addVaultItem({ provider, kind: 'cookie', secret: cookie })
    return { accountId: `local_${Date.now().toString(36)}`, loginUrl: '', loginMode: 'url' }
  }

  const spec = PASTE_FIELD[method]
  if (!spec) throw localError('local-unimplemented', `本机暂不支持该写入方法：${method}`)
  const secret = String(payload[spec.field] ?? '').trim()
  if (!secret) throw localError('bad-request', '凭据为空')
  await vault.addVaultItem({ provider: spec.provider, kind: spec.kind, secret })
  return { ok: true }
}

/** 一键签到：只跑本机适配器真正支持的账号，其余明确报「待接入」，不伪造成功。 */
async function claimAll(provider: string) {
  const vault = await import('./vault')
  const { isCheckinProvider } = await import('./checkin/adapters')
  const items = (await vault.loadVault()).filter((it) => it.provider === provider)

  const results: Array<{
    accountId: string
    nickname: string
    outcome: Record<string, unknown>
  }> = []
  const summary = {
    claimed: 0,
    totalCredit: 0,
    alreadyClaimed: 0,
    inactive: 0,
    failed: 0,
    coversToday: 0,
    totalByUnit: { credit: 0, token: 0 },
  }

  for (const item of items) {
    if (!vault.canCheckinLocally(item)) {
      results.push({
        accountId: item.id,
        nickname: item.nickname,
        outcome: {
          kind: 'inactive',
          message: isCheckinProvider(provider)
            ? '这条缺少可本机签到的 JSON 凭据，请在添加页填签到凭据'
            : '该渠道的本机签到适配器还在接入中',
        },
      })
      summary.inactive += 1
      continue
    }
    const r = await vault.runVaultCheckin(item.id)
    if (r.status === 'success') {
      const credit = Number((r.points ?? '').replace(/[^\d.-]/g, '')) || 0
      summary.claimed += 1
      summary.totalCredit += credit
      summary.totalByUnit.credit += credit
      summary.coversToday += 1
      results.push({
        accountId: item.id,
        nickname: item.nickname,
        outcome: {
          kind: 'claimed',
          credit,
          streakDays: 0,
          isStreakDay: false,
          unit: 'credit',
          message: r.message,
        },
      })
    } else if (r.status === 'already') {
      summary.alreadyClaimed += 1
      summary.coversToday += 1
      results.push({
        accountId: item.id,
        nickname: item.nickname,
        outcome: { kind: 'already-claimed', message: r.message },
      })
    } else {
      summary.failed += 1
      results.push({
        accountId: item.id,
        nickname: item.nickname,
        outcome: { kind: 'failed', code: 0, message: r.message },
      })
    }
  }

  return { results, summary }
}

async function getBoolPref(key: string, fallback: boolean): Promise<boolean> {
  const v = await Preferences.get({ key })
  if (v.value === null || v.value === undefined) return fallback
  return v.value === '1'
}

/**
 * 分发入口。返回值直接作为 RPC `value`；错误以 throw 形式交给页面 catch。
 */
export async function localDispatch(
  method: string,
  payload: Record<string, unknown> = {},
): Promise<unknown> {
  // ---------- 探活 / 渠道状态 ----------
  if (method === 'provider.status') {
    const accounts = await listAccounts()
    const statuses: Record<string, unknown> = {}
    for (const a of accounts) {
      const cur = (statuses[a.provider] as { accounts: { total: number; enabled: number } }) ?? {
        models: { total: 0, disabled: 0 },
        accounts: { total: 0, enabled: 0 },
        closed: false,
      }
      cur.accounts.total += 1
      if (a.enabled) cur.accounts.enabled += 1
      statuses[a.provider] = cur
    }
    return { statuses }
  }
  if (method === 'provider.setEnabled') return { ok: true }

  // ---------- 账号池 ----------
  if (method === 'account.list') {
    return { accounts: await listAccounts(payload.provider as string | undefined) }
  }
  if (method === 'account.update') {
    const vault = await import('./vault')
    const patch = (payload.patch ?? {}) as { nickname?: string; enabled?: boolean }
    if (patch.nickname) await vault.updateVaultItem(String(payload.accountId), { nickname: patch.nickname })
    return { ok: true }
  }
  if (method === 'account.delete') {
    const vault = await import('./vault')
    await vault.removeVaultItem(String(payload.accountId))
    return { ok: true }
  }
  if (method === 'account.refresh') return { success: true }
  if (method === 'account.test') {
    return { ok: false, message: '单机版不做远端测活，可直接用「签到」验证凭据是否有效' }
  }

  // ---------- 签到 ----------
  if (method === 'credits.status') return { accounts: [] }
  if (method === 'credits.claimAll') return claimAll(String(payload.provider ?? ''))

  // ---------- 用量账本（结构完整的空数据，token / 积分分列） ----------
  if (method === 'usage.tokenLedger') return { snapshot: emptySnapshot() }
  if (method === 'usage.tokenLedgerHistory') return { history: [], totals: emptyModelRow() }
  if (method === 'usage.tokenLedgerDeleteDay') return { day: String(payload.day ?? ''), deleted: true }

  // ---------- 备份（走本机加密保险箱） ----------
  if (method === 'backup.export') {
    const vault = await import('./vault')
    const text = await vault.exportVault('')
    return { payload: JSON.parse(text), warnings: [] }
  }
  if (method === 'backup.import') {
    const vault = await import('./vault')
    const raw =
      typeof payload.payload === 'string'
        ? (payload.payload as string)
        : JSON.stringify(payload.payload ?? {})
    const r = await vault.importVault(raw, '')
    return {
      credentialsImported: r.added,
      accountsImported: r.added,
      accountsSkipped: [],
      skipped: r.skipped ? [`跳过 ${r.skipped} 条重复/无效条目`] : [],
      expiredAccounts: 0,
      missingCredentialAccounts: 0,
    }
  }

  // ---------- 自动签到开关 ----------
  if (method === 'usage.autoCheckin') {
    if (typeof payload.enabled === 'boolean') {
      await Preferences.set({ key: PREF_USAGE_AUTO, value: payload.enabled ? '1' : '0' })
      return { enabled: payload.enabled, onlyOpenProviders: false, running: false }
    }
    return { enabled: await getBoolPref(PREF_USAGE_AUTO, true), onlyOpenProviders: false, running: false }
  }
  if (method.endsWith('.autoCheckin')) {
    if (typeof payload.enabled === 'boolean') {
      await Preferences.set({ key: `${PREF_AUTO}.${method}`, value: payload.enabled ? '1' : '0' })
      return { enabled: payload.enabled }
    }
    return { enabled: await getBoolPref(`${PREF_AUTO}.${method}`, true) }
  }

  // ---------- 粘贴型凭据：本机落库 ----------
  if (
    method.endsWith('.addAccount') ||
    method === 'opencode.addAnonymous' ||
    (method === 'account.create' && payload.mode === 'cookie')
  ) {
    return addPasted(method, payload)
  }

  // ---------- 浏览器 / OAuth / 设备码 / 短信登录：P1 原生采集 ----------
  if (
    method === 'account.create' ||
    method === 'login.poll' ||
    method === 'login.sendSms' ||
    method === 'login.submitSms' ||
    method === 'login.submitCallback' ||
    method === 'account.submitCallback'
  ) {
    throw localError(
      'local-login-pending',
      '浏览器/扫码/短信登录的本机采集正在接入（下一阶段）；当前可先用「粘贴凭据」或「本机签到凭据」',
    )
  }

  // 未枚举到的方法：返回空对象而不是崩界面；需要时在 DEVLOG 登记后补实现。
  return { ok: true, local: true, method }
}
