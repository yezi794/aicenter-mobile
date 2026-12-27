import { PROVIDERS } from '../providers'
import { getSite } from '../ac/official'
import { isCheckinProvider, hasBalanceProbe } from '../checkin/adapters'

// 只在编译期注册。配置不从 URL、备份或远端脚本读取。
export type ModelApi = Readonly<{ label: string; base: string; docs: string; hint: string }>
const model = (label: string, base: string, docs: string, hint: string): ModelApi =>
  Object.freeze({ label, base, docs, hint })
const apis: Readonly<Partial<Record<string, ModelApi>>> = Object.freeze({
  agnescode: model(
    'Agnes AI · 中国',
    'https://api.agnes-ai.cn/v1',
    'https://www.agnes-ai.cn/zh-Hans/docs/quickstart',
    '填写中国站开发者 API Key 和支持聊天补全的模型。',
  ),
  agnescodeintl: model(
    'Agnes AI · 国际',
    'https://apihub.agnes-ai.com/v1',
    'https://www.agnes-ai.com/en/docs/quickstart',
    '仅使用国际站开发者密钥和模型名。',
  ),
  baizhi: model(
    '长亭百智云模型广场',
    'https://model-square.app.baizhi.cloud/v1',
    'https://model-square.app.baizhi.cloud/guide',
    '使用模型广场的 API Token。MonkeyCode 的账户权限单独管理。',
  ),
  minimax: model(
    'MiniMax 开放平台 · 中国',
    'https://api.minimax.cn/v1',
    'https://platform.minimax.cn/docs/api-reference/text-openai-api',
    '使用中国站通用 API Key。编程套餐请核对适用范围。',
  ),
  minimaxintl: model(
    'MiniMax 开放平台 · 国际',
    'https://api.minimax.io/v1',
    'https://platform.minimax.io/docs/api-reference/text-openai-api',
    '仅使用国际站通用 API Key。',
  ),
  modelscope: model(
    '魔搭 API 推理',
    'https://api-inference.modelscope.cn/v1',
    'https://www.modelscope.cn/docs/model-service/API-Inference/intro',
    '使用个人访问令牌和支持 API 推理的完整模型 ID。',
  ),
  qiniu: model(
    '七牛云 AI 推理',
    'https://api.qnaigc.com/v1',
    'https://developer.qiniu.com/products/aitokenapi/inference-api/1-real-time-ai-interface-api',
    '使用 AI 推理专用 API Key，勿填云账户的 AccessKey 或 SecretKey。',
  ),
  cline: model(
    'ClinePass · 存量用户',
    'https://api.cline.bot/api/v1',
    'https://docs.cline.bot/getting-started/clinepass',
    '请先阅读迁移说明。只接受仍有权限的 ClinePass Key 和 cline-pass/ 开头的完整模型名。',
  ),
  gemini: model(
    'Gemini Developer API',
    'https://generativelanguage.googleapis.com/v1beta/openai',
    'https://ai.google.dev/gemini-api/docs/openai',
    '需要开发者 API Key。Code Assist 的 IDE 登录不会授予此权限。',
  ),
  zcode: model(
    '智谱开放平台 · 通用 API',
    'https://open.bigmodel.cn/api/paas/v4',
    'https://docs.bigmodel.cn/',
    '独立使用中国站通用模型 API。请勿填写 ZCode 登录信息或 Coding Plan 专用密钥。',
  ),
  doubao: model(
    '火山方舟 · 北京',
    'https://ark.cn-beijing.volces.com/api/v3',
    'https://www.volcengine.com/docs/82379',
    '使用北京区域方舟 API Key，填写模型 ID 或推理接入点 ID。豆包网页账号不通用。',
  ),
  opencode: model(
    'OpenCode Console · OpenAI 网关',
    'https://opencode.ai/inference/openai/v1',
    'https://opencode.ai/docs/console/gateways/',
    '只用于支持此网关的工作区和模型。请勿混用 Go 或 Zen 专用端点。',
  ),
})
const help: Readonly<Partial<Record<string, [string, string]>>> = Object.freeze({
  codearts: [
    'https://support.huaweicloud.com/bestpractice-devcloud/devcloud_practice_2010.html',
    '查看华为云项目准备步骤',
  ],
  deveco: [
    'https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/ide-deveco-code-install/',
    '查看 DevEco Code 安装与登录步骤',
  ],
})
export const workspaceIds = Object.freeze([
  'buddy',
  'workbuddy',
  'qoder',
  'qodercn',
  'trae',
  'raccoon',
  'minimax',
  'minimaxintl',
  'accio',
  'astudio',
  'agnescode',
  'agnescodeintl',
  'qurwork',
  'marvis',
  'magicrew',
  'magicrewintl',
  'loomy',
  'doubao',
  'todayintl',
  'modelscope',
  'qiniu',
  'baizhi',
  'opencode',
  'monkeycode',
])
export const csvNotes: Readonly<Record<string, Readonly<{ guide: string; apiNote: string }>>> = Object.freeze({
  "codearts": {
    "guide": "进入华为云控制台，选择 CodeArts 与正确的区域。",
    "apiNote": ""
  },
  "buddy": {
    "guide": "使用腾讯产品页提供的账号入口或官方插件完成登录。",
    "apiNote": ""
  },
  "workbuddy": {
    "guide": "请在国际版页面或其官方客户端登录。",
    "apiNote": ""
  },
  "lobsterai": {
    "guide": "在有道官方客户端登录后查看订阅与积分。",
    "apiNote": ""
  },
  "qoder": {
    "guide": "使用国际站账号，确认域名为 qoder.com。",
    "apiNote": ""
  },
  "qodercn": {
    "guide": "选择中国站的登录入口，国内外账号分开管理。",
    "apiNote": ""
  },
  "trae": {
    "guide": "在 TRAE 中国站完成官方授权。",
    "apiNote": ""
  },
  "cline": {
    "guide": "Cline 已关闭新账号注册，现有账号服务计划于 2027 年 1 月 15 日结束。请参照官方说明选择兼容的模型服务。",
    "apiNote": "请先阅读迁移说明。只接受仍有权限的 ClinePass Key 和 cline-pass/ 开头的完整模型名。"
  },
  "raccoon": {
    "guide": "选择商汤小浣熊的工作台入口。",
    "apiNote": ""
  },
  "minimax": {
    "guide": "国内开放平台的 API Key 与签到登录态用途不同。",
    "apiNote": "使用中国站通用 API Key。编程套餐请核对适用范围。"
  },
  "minimaxintl": {
    "guide": "在国际版 API 平台管理个人授权，注意区分地区。",
    "apiNote": "仅使用国际站通用 API Key。"
  },
  "zcode": {
    "guide": "在 ZCode 官方客户端选择对应的智谱账号。",
    "apiNote": "独立使用中国站通用模型 API。请勿填写 ZCode 登录信息或 Coding Plan 专用密钥。"
  },
  "gemini": {
    "guide": "按 Google 的步骤在 IDE 里关联账号。",
    "apiNote": "需要开发者 API Key。Code Assist 的 IDE 登录不会授予此权限。"
  },
  "officeace": {
    "guide": "参照华为云 OfficeAce 官方快速入门完成登录。",
    "apiNote": ""
  },
  "accio": {
    "guide": "进入 Accio 工作台，按官网提示登录。",
    "apiNote": ""
  },
  "astudio": {
    "guide": "选择讯飞 AStudio 的登录或客户端入口。",
    "apiNote": ""
  },
  "agnescode": {
    "guide": "在国内版页面管理服务与个人授权。",
    "apiNote": "填写中国站开发者 API Key 和支持聊天补全的模型。"
  },
  "agnescodeintl": {
    "guide": "选择国际站使用的账号与工作区。",
    "apiNote": "仅使用国际站开发者密钥和模型名。"
  },
  "qurwork": {
    "guide": "在 QuWork 官网选择桌面端或官方登录入口。",
    "apiNote": ""
  },
  "deveco": {
    "guide": "在 DevEco Studio 内按官方指引关联华为开发者账号。",
    "apiNote": ""
  },
  "marvis": {
    "guide": "从腾讯 Marvis 官网进入对应客户端。",
    "apiNote": ""
  },
  "magicrew": {
    "guide": "登录超级麦吉后选择正确的组织。",
    "apiNote": ""
  },
  "magicrewintl": {
    "guide": "在 MagiCrew 国际版选取工作区。",
    "apiNote": ""
  },
  "loomy": {
    "guide": "进入讯飞 Loomy，按其页面显示的方式登录。",
    "apiNote": ""
  },
  "autoclaw": {
    "guide": "在中国版 AutoClaw 客户端完成登录。",
    "apiNote": ""
  },
  "autoclawintl": {
    "guide": "按国际版指引在客户端完成首次设置。",
    "apiNote": ""
  },
  "doubao": {
    "guide": "在豆包官方会话页面选择登录。",
    "apiNote": "使用北京区域方舟 API Key，填写模型 ID 或推理接入点 ID。豆包网页账号不通用。"
  },
  "today": {
    "guide": "按中国版指引选择对应设备。",
    "apiNote": ""
  },
  "todayintl": {
    "guide": "在 Today 国际站选择适用的官方客户端。",
    "apiNote": ""
  },
  "modelscope": {
    "guide": "在魔搭个人中心管理本人获授权使用的 API 访问令牌。",
    "apiNote": "使用个人访问令牌和支持 API 推理的完整模型 ID。"
  },
  "qiniu": {
    "guide": "前往七牛云 AI 推理控制台管理 API Key。",
    "apiNote": "使用 AI 推理专用 API Key，勿填云账户的 AccessKey 或 SecretKey。"
  },
  "baizhi": {
    "guide": "从长亭百智云官网进入控制台。",
    "apiNote": "使用模型广场的 API Token。MonkeyCode 的账户权限单独管理。"
  },
  "opencode": {
    "guide": "在 OpenCode Console 登录并选择相应工作区。",
    "apiNote": "只用于支持此网关的工作区和模型。请勿混用 Go 或 Zen 专用端点。"
  },
  "monkeycode": {
    "guide": "在长亭百智云的 MonkeyCode 页面选择入口。",
    "apiNote": ""
  },
  "monkeycodeintl": {
    "guide": "官方项目提供的在线地址。尚未核实独立国际账号体系。",
    "apiNote": ""
  }
})

export const plugins = Object.freeze(
  PROVIDERS.map(({ id, name }) => {
    const site = getSite(id)
    if (!site) throw new Error('缺少渠道入口 ' + id)
    const api = Object.prototype.hasOwnProperty.call(apis, id) ? apis[id] : undefined
    if (
      api &&
      [api.base, api.docs].some((s) => {
        const u = new URL(s)
        return u.protocol !== 'https:' || u.username || u.password || u.hash || u.search
      })
    )
      throw new Error('地址错误 ' + id)
    return Object.freeze({
      id,
      name,
      help: help[id],
      workspace: workspaceIds.includes(id),
      site: Object.freeze(site),
      api,
      csvGuide: csvNotes[id]?.guide ?? '',
      csvApiNote: csvNotes[id]?.apiNote ?? '',
      canOpen: id !== 'monkeycodeintl',
      checkin: isCheckinProvider(id),
      balance: hasBalanceProbe(id),
    })
  }),
)

export const pluginFor = (id: string) => plugins.find((x) => x.id === id)
