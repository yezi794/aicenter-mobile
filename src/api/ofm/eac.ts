/**
 * EAC 协作渠道授权（GitHub 点 Star 解锁）。
 *
 * 官方 OFM 桌面端的规则：EAC 渠道的对话在服务器侧校验授权 —— 用 GitHub 登录，
 * 并给 `Ebony-Vinyl/dsh-our-free-model` 点一个 Star 即解锁，取消 Star 后失效。
 *
 * 本机版能做的部分（不伪造）：
 *  1) 跳 GitHub 仓库页让用户登录并点 Star（系统浏览器 / 应用内标签打开）；
 *  2) **真去核对**：抓 `https://github.com/<login>?tab=stars` 的星标列表，
 *     看里面有没有这个仓库（不需要 token，也不吃 API 限流）；
 *  3) 核对通过后把授权状态存本机，解锁 EAC 模型清单与「粘贴 EAC Key」入口。
 *
 * 做不到的部分也明说：EAC 会话令牌只能由官方桌面端用它自己的服务换取，
 * 手机端拿不到那个令牌；想让 EAC 模型真正出字，得把桌面端「API 接入」里的
 * EAC Key 粘过来。
 */
import { Preferences } from '@capacitor/preferences'
import { Browser } from '@capacitor/browser'
import { httpText } from './native-http'

export const EAC_REPO = 'Ebony-Vinyl/dsh-our-free-model'
export const EAC_REPO_URL = `https://github.com/${EAC_REPO}`
const STORE_KEY = 'aicenter.ofm.eac'
const UA =
  'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Mobile Safari/537.36'

export interface EacState {
  /** 校验用的 GitHub 用户名。 */
  login: string
  /** 已确认 Star（true 才算解锁）。 */
  starred: boolean
  /** 上次校验时间。 */
  checkedAt: number
  /** 手动确认（没联网核对成功时用户自己担保）。 */
  manual?: boolean
  /** 桌面端导出的 EAC Key（可选，有了才能真跑 EAC 模型）。 */
  key?: string
  /** EAC Key 的来源说明（如「桌面端 API 接入」）。 */
  keyNote?: string
}

export const eacState = { current: null as EacState | null }

let loaded = false

export async function loadEac(): Promise<EacState | null> {
  if (loaded) return eacState.current
  loaded = true
  try {
    const raw = await Preferences.get({ key: STORE_KEY })
    if (raw.value) eacState.current = JSON.parse(raw.value) as EacState
  } catch {
    eacState.current = null
  }
  return eacState.current
}

export async function saveEac(next: EacState | null): Promise<void> {
  eacState.current = next
  loaded = true
  if (!next) {
    await Preferences.remove({ key: STORE_KEY })
    return
  }
  await Preferences.set({ key: STORE_KEY, value: JSON.stringify(next) })
}

/** 打开仓库页给用户点 Star（优先系统浏览器，失败退回应用内标签页）。 */
export async function openEacRepo(): Promise<void> {
  try {
    await Browser.open({ url: EAC_REPO_URL, presentationStyle: 'fullscreen' })
    return
  } catch {
    // 没有 Browser 插件时退回 window.open
  }
  window.open(EAC_REPO_URL, '_blank')
}

export interface StarCheck {
  /** 是否成功完成核对（false = 网络/限流/用户不存在，需要手动确认）。 */
  checked: boolean
  starred: boolean
  message: string
}

/** 用 GitHub API 查星标（未登录每小时 60 次；超了就退回抓网页）。null = 这条路不通。 */
async function checkByApi(user: string): Promise<StarCheck | null> {
  for (let page = 1; page <= 4; page++) {
    let res: { status: number; text: string }
    try {
      res = await httpText({
        url: `https://api.github.com/users/${encodeURIComponent(user)}/starred?per_page=100&page=${page}`,
        headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' },
      })
    } catch {
      return null
    }
    if (res.status === 403 || res.status === 429) return null
    if (res.status === 404) {
      return { checked: true, starred: false, message: `GitHub 上找不到用户「${user}」` }
    }
    if (res.status >= 400) return null
    let list: { full_name?: string }[]
    try {
      list = JSON.parse(res.text) as { full_name?: string }[]
    } catch {
      return null
    }
    if (!Array.isArray(list)) return null
    if (list.some((r) => (r.full_name ?? '').toLowerCase() === EAC_REPO.toLowerCase())) {
      return { checked: true, starred: true, message: `已确认 @${user} Star 了 ${EAC_REPO}（GitHub API）` }
    }
    if (list.length < 100) {
      return {
        checked: true,
        starred: false,
        message: `@${user} 最近 ${(page - 1) * 100 + list.length} 个星标里没有 ${EAC_REPO}（刚点完等几秒再试）`,
      }
    }
  }
  return {
    checked: true,
    starred: false,
    message: `@${user} 星标超过 400 个，只查了最近 400 个；确认点过就用「手动确认」`,
  }
}

/** 抓网页兜底（不需要 token，也不吃 API 限流），最多翻 3 页。 */
async function checkByHtml(user: string): Promise<StarCheck> {
  const hit = new RegExp(`href="/${EAC_REPO.replace('/', '\\/')}(?=["/?#])`, 'i')
  for (let page = 1; page <= 3; page++) {
    let html = ''
    try {
      const suffix = page === 1 ? '' : `&page=${page}`
      const res = await httpText({
        url: `https://github.com/${encodeURIComponent(user)}?tab=stars${suffix}`,
        headers: { 'User-Agent': UA, Accept: 'text/html' },
      })
      if (res.status === 404) {
        return { checked: true, starred: false, message: `GitHub 上找不到用户「${user}」` }
      }
      if (res.status >= 400) {
        return { checked: false, starred: false, message: `GitHub 返回 ${res.status}，稍后再试或手动确认` }
      }
      html = res.text
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return { checked: false, starred: false, message: `没能联网核对：${msg}` }
    }
    if (hit.test(html)) {
      return { checked: true, starred: true, message: `已确认 @${user} Star 了 ${EAC_REPO}（网页核对）` }
    }
    if (!/octicon-star|starred-repo|codeRepository/.test(html)) break
  }
  return {
    checked: true,
    starred: false,
    message: `@${user} 的星标列表里没找到 ${EAC_REPO}（刚点完可以等几秒再试；确认点过就用手动确认）`,
  }
}

/** 先走 API（快、准），限流或异常就抓网页。 */
export async function verifyStar(login: string): Promise<StarCheck> {
  const user = (login ?? '').trim().replace(/^@/, '')
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(user)) {
    return { checked: false, starred: false, message: 'GitHub 用户名格式不对' }
  }
  const viaApi = await checkByApi(user)
  if (viaApi) return viaApi
  return checkByHtml(user)
}
