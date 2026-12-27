/** 渠道图标（构建时从各官网抓的真实 favicon，转成 128px PNG / 原始 SVG）。 */
const FILES: Record<string, string> = {
  accio: 'accio.svg',
  agnescode: 'agnescode.png',
  agnescodeintl: 'agnescodeintl.png',
  astudio: 'astudio.png',
  autoclaw: 'autoclaw.png',
  autoclawintl: 'autoclawintl.png',
  baizhi: 'baizhi.png',
  buddy: 'buddy.svg',
  cline: 'cline.png',
  codearts: 'codearts.png',
  deveco: 'deveco.png',
  doubao: 'doubao.png',
  gemini: 'gemini.png',
  lobsterai: 'lobsterai.png',
  loomy: 'loomy.png',
  magicrew: 'magicrew.png',
  magicrewintl: 'magicrewintl.png',
  marvis: 'marvis.png',
  minimax: 'minimax.png',
  minimaxintl: 'minimaxintl.png',
  modelscope: 'modelscope.png',
  monkeycode: 'monkeycode.png',
  monkeycodeintl: 'monkeycodeintl.png',
  officeace: 'officeace.png',
  opencode: 'opencode.png',
  qiniu: 'qiniu.png',
  qoder: 'qoder.svg',
  qodercn: 'qodercn.svg',
  qurwork: 'qurwork.svg',
  raccoon: 'raccoon.png',
  today: 'today.png',
  todayintl: 'todayintl.png',
  trae: 'trae.png',
  workbuddy: 'workbuddy.svg',
  zcode: 'zcode.png',
}

/** 图标地址；没抓到的返回空串，界面用首字母兜底。 */
export function brandIcon(id: string): string {
  const file = FILES[id]
  return file ? `${import.meta.env.BASE_URL}brand/${file}` : ''
}

export function brandColor(id: string): string {
  const palette = [
    '#3f6dff', '#22c58b', '#ff7a45', '#8a5cff', '#f0b429', '#12b0c9', '#e5484d', '#6d7dff',
  ]
  let hash = 0
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) % 9973
  return palette[hash % palette.length]!
}
