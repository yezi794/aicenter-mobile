/**
 * 后台遮挡 + 敏感输入掩码：切到后台/最近任务时把页面盖住，别让任务快照泄漏账号池。
 *
 * 注意这是**页面级**兜底，不是系统级防截屏：真防截屏要 `FLAG_SECURE`（见原生
 * `ScreenPrivacy.java`），网页层拿不到那一层。
 */
export function protectPage(): void {
  if (!document.createElement || !document.body) return
  const style = document.createElement('style')
  style.textContent = `
    html.ac-private body {visibility:hidden!important}
    html.ac-private {background:#132431!important}
    html.ac-private body:before {content:'AI Center · 已遮挡';position:fixed;inset:0;display:grid;place-items:center;background:#132431;color:#d4e5e5;font-size:18px;visibility:visible;z-index:2147483647}
    textarea.ac-masked { -webkit-text-security:disc !important; }
    .ac-link{display:flex;align-items:center;justify-content:space-between;width:100%;border:1px solid #38a99755;background:#38a99712;color:inherit;border-radius:13px;padding:12px;margin:12px 0;gap:10px;text-align:left;font-size:14px;line-height:1.45}
    .ac-link small{font-size:12px;opacity:.88}
  `
  document.head.appendChild(style)
  const cover = (): void => {
    document.documentElement.classList.add('ac-private')
  }
  const show = (): void => {
    if (!document.hidden) document.documentElement.classList.remove('ac-private')
  }
  document.addEventListener('visibilitychange', () => (document.hidden ? cover() : show()))
  window.addEventListener('pagehide', cover)
  window.addEventListener('pageshow', show)
  if (typeof MutationObserver === 'function') {
    const update = (): void => {
      if (!/^#\/(backup|accounts|gateway|settings|ofm|center)([/?]|$)/.test(location.hash)) return
      for (const field of Array.from(document.querySelectorAll('textarea'))) {
        if (/备份|cookie|凭据|口令|api.?key|token/i.test(field.placeholder || '')) field.classList.add('ac-masked')
      }
    }
    const observer = new MutationObserver(update)
    observer.observe(document.body, { childList: true, subtree: true })
    window.addEventListener('hashchange', update)
    update()
  }
}
