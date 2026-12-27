/**
 * 35 个渠道的静态目录（对应上游 `src/provider-registry.ts` 的 PROVIDER_REGISTRY，
 * 排除两个聚合层 `codely` / `aggregate`——它们不持有自己的账号池）。
 *
 * `kind` 决定「添加账号」走哪条流程：
 * - `url`   ：`account.create` 拿 `loginUrl` → 系统浏览器授权 → `login.poll`
 * - `sms`   ：`account.create` 拿占位 id → `login.sendSms` → `login.submitSms`
 * - `paste` ：不跳浏览器，直接调各自的前缀方法把凭据落地
 *
 * `extra` 是该渠道登录前必须由用户预选的项（对应 `new-account.js` 的
 * PROVIDERS_ASKING_OPTIONS + 各家独立弹窗）。
 */

export type ProviderKind = 'url' | 'sms' | 'paste'

export type ExtraField =
  | 'zcodeProvider'
  | 'accioRegion'
  | 'astudioMethod'
  | 'autoclawMode'
  | 'marvisLogin'
  | 'magicrewMode'
  | 'geminiProxy'
  | 'qoderProxy'
  | 'minimaxIntlProxy'

export interface PasteSpec {
  /** 提交用的 RPC 方法名（已逐个核实自上游）。 */
  method: string
  /** 载荷字段名。 */
  field: 'cookie' | 'apiKey'
  /** 输入框提示。 */
  hint: string
  /** opencode 额外支持匿名通道。 */
  anonymous?: boolean
}

export interface Provider {
  id: string
  name: string
  kind: ProviderKind
  extra?: ExtraField
  paste?: PasteSpec
  /** 附加说明（渲染在渠道行下面）。 */
  note?: string
}

export const PROVIDERS: readonly Provider[] = Object.freeze([
  // ---------- 浏览器授权 ----------
  { id: 'codearts', name: 'CodeArts（华为云）', kind: 'url', note: '回调要粘回来（点「提交回调链接」）' },
  { id: 'buddy', name: 'CodeBuddy（腾讯）', kind: 'url' },
  { id: 'workbuddy', name: 'WorkBuddy（国际版）', kind: 'url' },
  { id: 'lobsterai', name: 'LobsterAI（有道）', kind: 'url' },
  { id: 'qoder', name: 'Qoder', kind: 'url', extra: 'qoderProxy' },
  { id: 'qodercn', name: 'Qoder（中国版）', kind: 'url' },
  { id: 'trae', name: 'TRAE（字节）', kind: 'url', note: '回调要粘回来（点「提交回调链接」）' },
  { id: 'cline', name: 'Cline', kind: 'url' },
  { id: 'raccoon', name: 'Raccoon（商汤）', kind: 'url' },
  { id: 'minimax', name: 'MiniMax Code（中国版）', kind: 'url', note: '会先登出网页版会话，再开授权页' },
  { id: 'minimaxintl', name: 'MiniMax Code（国际版）', kind: 'url', extra: 'minimaxIntlProxy' },
  { id: 'zcode', name: 'ZCode（智谱）', kind: 'url', extra: 'zcodeProvider' },
  { id: 'gemini', name: 'Gemini Code Assist', kind: 'url', extra: 'geminiProxy' },
  { id: 'officeace', name: 'OfficeAce', kind: 'url' },
  { id: 'accio', name: 'Accio（阿里）', kind: 'url', extra: 'accioRegion' },
  { id: 'astudio', name: 'AStudio（讯飞）', kind: 'url', extra: 'astudioMethod' },
  { id: 'agnescode', name: 'AgnesCode', kind: 'url' },
  { id: 'agnescodeintl', name: 'AgnesCode（国际版）', kind: 'url' },
  { id: 'qurwork', name: 'QuWork', kind: 'url' },
  { id: 'deveco', name: 'DevEco Code（华为）', kind: 'url' },
  { id: 'marvis', name: '腾讯 Marvis', kind: 'url', extra: 'marvisLogin' },
  { id: 'magicrew', name: '超级麦吉', kind: 'url', extra: 'magicrewMode' },
  { id: 'magicrewintl', name: 'MagiCrew（国际版）', kind: 'url', note: '国内版与国际版账号不互通' },

  // ---------- 短信验证码 ----------
  {
    id: 'loomy',
    name: 'Loomy（讯飞）',
    kind: 'sms',
    note: '主路径是微信扫码；这里的短信登录是备用路径',
  },
  {
    id: 'autoclaw',
    name: 'AutoClaw（智谱）',
    kind: 'sms',
    extra: 'autoclawMode',
    note: '选「一键导入」读的是 Hub 电脑上的桌面端凭据',
  },
  {
    id: 'autoclawintl',
    name: 'AutoClaw（国际版）',
    kind: 'sms',
    extra: 'autoclawMode',
    note: '国际版读的是另一套目录，别和国内版混用',
  },

  // ---------- 粘贴凭据 ----------
  {
    id: 'doubao',
    name: '豆包（字节）',
    kind: 'paste',
    paste: {
      method: 'account.create',
      field: 'cookie',
      hint: '浏览器登录豆包后，把整段 Cookie 请求头粘进来（含 sessionid 即可）',
    },
  },
  {
    id: 'today',
    name: 'Today（国内版）',
    kind: 'paste',
    paste: { method: 'today.addAccount', field: 'cookie', hint: '粘贴整段 Cookie 头，或 Copy as cURL' },
  },
  {
    id: 'todayintl',
    name: 'Today（国际版）',
    kind: 'paste',
    paste: { method: 'todayintl.addAccount', field: 'cookie', hint: '粘贴整段 Cookie 头，或 Copy as cURL' },
  },
  {
    id: 'modelscope',
    name: 'ModelScope（魔搭）',
    kind: 'paste',
    paste: { method: 'modelscope.addAccount', field: 'apiKey', hint: '粘贴魔搭访问令牌（ms-…）' },
  },
  {
    id: 'qiniu',
    name: 'Qiniu（七牛云）',
    kind: 'paste',
    paste: { method: 'qiniu.addAccount', field: 'apiKey', hint: '粘贴七牛云 API Key（sk-…）' },
  },
  {
    id: 'baizhi',
    name: '百智云',
    kind: 'paste',
    paste: { method: 'baizhi.addAccount', field: 'apiKey', hint: '粘贴百智云 API Key（sk-…）' },
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    kind: 'paste',
    paste: {
      method: 'opencode.addAccount',
      field: 'apiKey',
      hint: '粘贴 OpenCode API Key；没有 Key 可勾选下面的匿名通道',
      anonymous: true,
    },
  },
  {
    id: 'monkeycode',
    name: 'MonkeyCode',
    kind: 'paste',
    paste: { method: 'monkeycode.addAccount', field: 'apiKey', hint: '粘贴 MonkeyCode API Key（oma_…）' },
  },
  {
    id: 'monkeycodeintl',
    name: 'MonkeyCode 国际站',
    kind: 'paste',
    paste: { method: 'monkeycodeintl.addAccount', field: 'apiKey', hint: '国际站 Key 与国内站不通用' },
  },
])

export const PROVIDER_IDS = PROVIDERS.map((p) => p.id)

export function providerById(id: string): Provider | undefined {
  return PROVIDERS.find((p) => p.id === id)
}

export function providerName(id: string): string {
  return providerById(id)?.name ?? id
}

/** 有账号池、能签到/统计的渠道 id 列表。 */
export const CHANNEL_IDS = PROVIDER_IDS.slice()
