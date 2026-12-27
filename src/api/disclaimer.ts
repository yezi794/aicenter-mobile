/** 免责声明：首次启动必须同意；「我的 → 免责声明」可随时重看。 */
import { Preferences } from '@capacitor/preferences'
import { shallowRef } from 'vue'

const KEY = 'aicenter.disclaimer.v3'

export const disclaimerAccepted = shallowRef(false)
let loaded = false

export const DISCLAIMER_TITLE = '免责声明'

export const DISCLAIMER_PARAGRAPHS: string[] = [
  '本应用（AI 聚合中心）是一个本地运行的渠道账号管理与会话辅助工具，仅供个人学习、研究与技术交流使用，不提供任何大模型服务本身，也不代表任何上游厂商。',
  '应用内所有模型、额度与积分均来自你自行注册并登录的第三方服务。登录态、Cookie、API Key 等凭据只保存在本机（Android KeyStore 加密），不会上传到任何服务器；请妥善保管你的设备与备份文件。',
  '自动签到、自动抓取登录态等功能只是替你执行你在网页上本来就能做的点击，可能因上游改版、风控策略而失效或触发限制。使用产生的一切后果（包括但不限于账号受限、数据丢失）由使用者自行承担。',
  '本应用与各渠道官方无任何隶属或合作关系。所有商标、名称归其各自权利人所有。请遵守各渠道的用户协议与所在地法律法规，不要用于批量注册、倒卖账号、恶意刷取等违规用途。',
  '本应用按「现状」提供，不附带任何明示或默示的担保；作者不对使用或无法使用本应用造成的任何直接或间接损失负责。继续使用即表示你已阅读、理解并同意以上条款。',
]

export async function loadDisclaimerAccepted(): Promise<boolean> {
  if (loaded) return disclaimerAccepted.value
  loaded = true
  try {
    const { value } = await Preferences.get({ key: KEY })
    disclaimerAccepted.value = value === '1'
  } catch {
    disclaimerAccepted.value = false
  }
  return disclaimerAccepted.value
}

export async function acceptDisclaimer(): Promise<void> {
  disclaimerAccepted.value = true
  loaded = true
  try {
    await Preferences.set({ key: KEY, value: '1' })
  } catch {
    /* ignore */
  }
}
