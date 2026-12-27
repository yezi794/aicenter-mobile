/**
 * 官方入口表：只放**固定的 HTTPS 页面**，由系统浏览器打开，App 不接管登录。
 *
 * 为什么不再在应用内抓 Cookie：越往后各家越依赖官方 OAuth / 设备授权 / 客户端，
 * 用 WebView 抓会话既不稳定也容易越界。这里只做「指路」，登录由用户在官方页面完成；
 * 只有明确提供「个人 API 密钥管理页」的渠道（第四位 `true`）才引导到本机 Key 表单。
 */
export type SiteTuple = [url: string, kind: string, guide: string, api?: true]

export const sites: Record<string, SiteTuple> = Object.freeze({
  codearts: ['https://www.huaweicloud.com/product/codearts.html', '产品官网', '进入华为云控制台，选择 CodeArts 与正确的区域。'],
  buddy: ['https://www.codebuddy.cn/', '产品官网', '使用腾讯产品页提供的账号入口或官方插件完成登录。'],
  workbuddy: ['https://www.workbuddy.ai/', '国际官网', '请在国际版页面或其官方客户端登录。'],
  lobsterai: ['https://lobsterai.youdao.com/', '官方客户端', '在有道官方客户端登录后查看订阅与积分。'],
  qoder: ['https://qoder.com/users/sign-in', '网页登录', '使用国际站账号，确认域名为 qoder.com。'],
  qodercn: ['https://qoder.cn/', '国内官网', '选择中国站的登录入口，国内外账号分开管理。'],
  trae: ['https://www.trae.cn/login', '网页登录', '在 TRAE 中国站完成官方授权。'],
  cline: [
    'https://docs.cline.bot/joining-replit',
    '官方迁移说明',
    'Cline 已关闭新账号注册，现有账号服务计划于 2027 年 1 月 15 日结束。请参照官方说明选择兼容的模型服务。',
  ],
  raccoon: ['https://xiaohuanxiong.com/', '产品官网', '选择商汤小浣熊的工作台入口。'],
  minimax: ['https://platform.minimax.cn/user-center/basic-information/interface-key', '密钥管理', '国内开放平台的 API Key 与签到登录态用途不同。', true],
  minimaxintl: ['https://platform.minimax.io/user-center/basic-information/interface-key', '密钥管理', '在国际版 API 平台管理个人授权，注意区分地区。', true],
  zcode: ['https://zcode.z.ai/', '官方客户端', '在 ZCode 官方客户端选择对应的智谱账号。'],
  gemini: ['https://developers.google.com/gemini-code-assist/docs/set-up-gemini', '授权指南', '按 Google 的步骤在 IDE 里关联账号。'],
  officeace: ['https://support.huaweicloud.com/qs-officeace/officeace_01_0001.html', '授权指南', '参照华为云 OfficeAce 官方快速入门完成登录。'],
  accio: ['https://www.accio.com/', '产品官网', '进入 Accio 工作台，按官网提示登录。'],
  astudio: ['https://agent.xfyun.cn/overview/', '产品官网', '选择讯飞 AStudio 的登录或客户端入口。'],
  agnescode: ['https://agnes-ai.cn/agnescode', '国内官网', '在国内版页面管理服务与个人授权。', true],
  agnescodeintl: ['https://agnes-ai.com/agnescode', '国际官网', '选择国际站使用的账号与工作区。', true],
  qurwork: ['https://quwork.cn/', '产品官网', '在 QuWork 官网选择桌面端或官方登录入口。'],
  deveco: ['https://developer.huawei.com/consumer/cn/deveco-studio/', '官方客户端', '在 DevEco Studio 内按官方指引关联华为开发者账号。'],
  marvis: ['https://marvis.qq.com/', '产品官网', '从腾讯 Marvis 官网进入对应客户端。'],
  magicrew: ['https://www.letsmagic.cn/', '国内官网', '登录超级麦吉后选择正确的组织。'],
  magicrewintl: ['https://www.magicrew.ai/', '国际官网', '在 MagiCrew 国际版选取工作区。'],
  loomy: ['https://loomy.xunfei.cn/', '产品官网', '进入讯飞 Loomy，按其页面显示的方式登录。'],
  autoclaw: ['https://autoclaw.zhipuai.cn/', '官方客户端', '在中国版 AutoClaw 客户端完成登录。'],
  autoclawintl: ['https://autoclaw.z.ai/en/docs/getting-started/', '授权指南', '按国际版指引在客户端完成首次设置。'],
  doubao: ['https://www.doubao.com/chat/', '网页工作台', '在豆包官方会话页面选择登录。'],
  today: ['https://todayai.cn/downloads', '官方客户端', '按中国版指引选择对应设备。'],
  todayintl: ['https://today.ai/', '国际官网', '在 Today 国际站选择适用的官方客户端。'],
  modelscope: ['https://www.modelscope.cn/my/myaccesstoken', '密钥管理', '在魔搭个人中心管理本人获授权使用的 API 访问令牌。', true],
  qiniu: ['https://portal.qiniu.com/ai-inference/api-key', '密钥管理', '前往七牛云 AI 推理控制台管理 API Key。', true],
  baizhi: ['https://www.baizhi.cloud/', '产品官网', '从长亭百智云官网进入控制台。'],
  opencode: ['https://opencode.ai/console/login', '网页登录', '在 OpenCode Console 登录并选择相应工作区。', true],
  monkeycode: ['https://auth.baizhi.cloud/landing/monkeycode', '国内官网', '在长亭百智云的 MonkeyCode 页面选择入口。'],
  monkeycodeintl: ['https://monkeycode-ai.net/', '项目在线入口', '官方项目提供的在线地址。尚未核实独立国际账号体系。'],
})

export interface SiteEntry {
  url: string
  kind: string
  guide: string
  api: boolean
  host: string
}

export function getSite(id: string): SiteEntry | null {
  if (!Object.prototype.hasOwnProperty.call(sites, id)) return null
  const [url, kind, guide, api] = sites[id]
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null
  return { url, kind, guide, api: !!api, host: parsed.hostname }
}

export async function openSite(id: string, open: (url: string) => Promise<void>): Promise<{ state: string; host: string }> {
  const entry = getSite(id)
  if (!entry) throw new Error('尚未确认官方入口')
  await open(entry.url)
  return { state: 'opened', host: entry.host }
}
