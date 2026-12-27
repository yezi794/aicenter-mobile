/**
 * 冒烟测试：起 mock hub → 用 headless Chromium 把 6 个页面各过一遍并截图。
 *
 * 跑法：node scripts/smoke.mjs        截图输出到 shots/
 * 判据：任何 console error / 未捕获异常 / 页面空白 都算失败（退出码 1）。
 */
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const HERE = fileURLToPath(new URL('.', import.meta.url))

/** 本机签到走各家官方域名；Web 端（不是 Capacitor）跨域必被拦，属预期，别计成问题。 */
const CHECKIN_HOSTS = ['api.trae.cn', 'api.trae.ai', 'openapi.qoder.com.cn', 'openapi.qoder.sh', 'agent.minimax.cn']
const isExpectedCrossOrigin = (url) => CHECKIN_HOSTS.some((h) => url.includes(h))
const PORT = 8399
const BASE = `http://127.0.0.1:${PORT}`
const SHOTS = new URL('../shots/', import.meta.url)
const CHROME = process.env.CHROME_PATH || '/usr/local/bin/chromium'

const ROUTES = [
  ['overview', '总览'],
  ['accounts', '账号'],
  ['accounts/add', '添加账号'],
  ['login-guide', '登录方式总览'],
  ['checkin', '签到'],
  ['usage', '用量'],
  ['backup', '备份'],
  ['settings', '设置'],
]

function waitPort(url, timeoutMs = 15_000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const r = await fetch(url)
        if (r.ok) return resolve()
      } catch {
        /* 还没起来 */
      }
      if (Date.now() - started > timeoutMs) return reject(new Error('mock hub 起不来'))
      setTimeout(tick, 200)
    }
    void tick()
  })
}

await mkdir(SHOTS, { recursive: true })

const mock = spawn(process.execPath, [`${HERE}mock-hub.mjs`, String(PORT)], { stdio: 'inherit' })
await waitPort(`${BASE}/`)

const problems = []
const browser = await puppeteer.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
})

try {
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  page.on('console', (m) => {
    if (m.type() !== 'error') return
    const at = m.location()?.url ?? ''
    if (isExpectedCrossOrigin(m.text()) || isExpectedCrossOrigin(at)) return
    problems.push(`[console] ${m.text()}`)
  })
  page.on('pageerror', (e) => problems.push(`[pageerror] ${e.message}`))
  page.on('requestfailed', (r) => {
    const u = r.url()
    if (u.startsWith('data:') || isExpectedCrossOrigin(u)) return
    problems.push(`[requestfailed] ${u} ${r.failure()?.errorText ?? ''}`)
  })

  await page.evaluateOnNewDocument((base, key) => {
    localStorage.setItem('CapacitorStorage.hub.baseUrl', base)
    localStorage.setItem('CapacitorStorage.hub.apiKey', key)
  }, BASE, 'mock-key')

  for (const [route, label] of ROUTES) {
    await page.goto(`${BASE}/#/${route}`, { waitUntil: 'networkidle2' })
    await new Promise((r) => setTimeout(r, 700))
    const text = await page.evaluate(() => document.body.innerText.trim())
    if (text.length < 20) problems.push(`[blank] /${route} 渲染内容过少：${JSON.stringify(text.slice(0, 60))}`)
    if (!text.includes(label) && route !== 'accounts/add') {
      problems.push(`[title] /${route} 页面上没看到「${label}」`)
    }
    await page.screenshot({ path: fileURLToPath(new URL(`${route.replace('/', '-')}.png`, SHOTS)), fullPage: true })
  }

  // 深色主题再拍两张，确认变量两套都成立
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }])
  for (const route of ['overview', 'checkin']) {
    await page.goto(`${BASE}/#/${route}`, { waitUntil: 'networkidle2' })
    await new Promise((r) => setTimeout(r, 600))
    await page.screenshot({ path: fileURLToPath(new URL(`${route.replace('/', '-')}-dark.png`, SHOTS)), fullPage: true })
  }
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }])

  // 交互：签到页点第一个「领取」
  await page.goto(`${BASE}/#/checkin`, { waitUntil: 'networkidle2' })
  await new Promise((r) => setTimeout(r, 600))
  const clicked = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find(
      (b) =>
        /领取|补签|签到/.test(b.textContent ?? '') &&
        !b.disabled &&
        !b.closest('.card.local'), // 本机签到那一块单独测，别混进来
    )
    if (!btn) return false
    btn.click()
    return true
  })
  await new Promise((r) => setTimeout(r, 1200))
  const afterClick = await page.evaluate(() => document.body.innerText)
  if (!clicked) problems.push('[click] 签到页找不到可点的领取按钮')
  else if (!/已领取|领到|无任务|已领|跳过|失败/.test(afterClick)) problems.push('[click] 点了领取没看到结果文案')
  await page.screenshot({ path: fileURLToPath(new URL('checkin-after-claim.png', SHOTS)), fullPage: true })

  // 交互：用量页切到「按渠道」
  await page.goto(`${BASE}/#/usage`, { waitUntil: 'networkidle2' })
  await new Promise((r) => setTimeout(r, 600))
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '按渠道')
    btn?.click()
  })
  await new Promise((r) => setTimeout(r, 400))
  const usageText = await page.evaluate(() => document.body.innerText)
  if (!/CodeArts|豆包|ModelScope/i.test(usageText)) problems.push('[usage] 按渠道里没看到渠道名')
  await page.screenshot({ path: fileURLToPath(new URL('usage-by-provider.png', SHOTS)), fullPage: true })

  // 交互：设置页展开打赏码，确认图片真的加载出来了
  await page.goto(`${BASE}/#/settings`, { waitUntil: 'networkidle2' })
  await new Promise((r) => setTimeout(r, 600))
  const donateShown = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('请作者喝杯咖啡'))
    if (!btn) return false
    btn.click()
    return true
  })
  await new Promise((r) => setTimeout(r, 800))
  const qrOk = await page.evaluate(() => {
    const img = document.querySelector('img.qr')
    return !!img && img.complete && img.naturalWidth > 0
  })
  if (!donateShown) problems.push('[donate] 设置页找不到打赏按钮')
  else if (!qrOk) problems.push('[donate] 打赏码图片没加载出来')
  await page.screenshot({ path: fileURLToPath(new URL('settings-donate.png', SHOTS)), fullPage: true })

  // 交互：账号页展开第一张卡的操作
  await page.goto(`${BASE}/#/accounts`, { waitUntil: 'networkidle2' })
  await new Promise((r) => setTimeout(r, 700))
  await page.screenshot({ path: fileURLToPath(new URL('accounts-list.png', SHOTS)), fullPage: true })

  // ---- 本机保险箱：粘贴 → 存手机 → 推送 ----
  await page.goto(`${BASE}/#/accounts/add?provider=qiniu`, { waitUntil: 'networkidle2' })
  await new Promise((r) => setTimeout(r, 500))
  await page.type('textarea', 'sk-qiniu-smoke-0001')
  const savedLocally = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('存到手机'))
    if (!btn) return false
    btn.click()
    return true
  })
  if (!savedLocally) problems.push('[vault] 添加页找不到「存到手机」')
  await new Promise((r) => setTimeout(r, 1200))
  const vaultText1 = await page.evaluate(() => document.body.innerText)
  if (!/本机保险箱/.test(vaultText1)) problems.push('[vault] 账号页没出现「本机保险箱」')
  if (!/待推送/.test(vaultText1)) problems.push('[vault] 存进去之后没显示「待推送」')
  await page.screenshot({ path: fileURLToPath(new URL('vault-pending.png', SHOTS)), fullPage: true })

  const pushed = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => /推送到 Hub|全部推送/.test(b.textContent ?? ''))
    if (!btn) return false
    btn.click()
    return true
  })
  if (!pushed) problems.push('[vault] 找不到推送按钮')
  await new Promise((r) => setTimeout(r, 1500))
  const vaultText2 = await page.evaluate(() => document.body.innerText)
  if (!/已推送/.test(vaultText2)) problems.push('[vault] 推送后没变成「已推送」')
  await page.screenshot({ path: fileURLToPath(new URL('vault-pushed.png', SHOTS)), fullPage: true })

  // ---- 登录第三步：三种链接形态给出三种不同做法 ----
  // ⚠️ 用**新页面**跑：这一串会真走完一次登录并自动跳转，混在主页面里会把
  //    后面用例的 hash 导航顶回去（主页面那条登录流还在轮询）。
  const lp = await browser.newPage()
  // ⚠️ 必须 bringToFront：后台标签页会被节流，Vue 的 out-in 过渡拿不到 transitionend，
  //    页面就停在上一条路由上（冒烟里踩了半天）。
  await lp.bringToFront()
  await lp.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  lp.on('console', (m) => {
    if (m.type() !== 'error') return
    const at = m.location()?.url ?? ''
    if (isExpectedCrossOrigin(m.text()) || isExpectedCrossOrigin(at)) return
    problems.push(`[console:login] ${m.text()}`)
  })
  lp.on('pageerror', (e) => problems.push(`[pageerror:login] ${e.message}`))
  await lp.evaluateOnNewDocument((base, key) => {
    localStorage.setItem('CapacitorStorage.hub.baseUrl', base)
    localStorage.setItem('CapacitorStorage.hub.apiKey', key)
  }, BASE, 'mock-key')
  await lp.goto(`${BASE}/#/accounts/add?provider=trae`, { waitUntil: 'networkidle2' })
  // ⚠️ 登录成功会自己 router.replace 走人；之后的跳转一律用 hash + 轮询确认生效，
  //    否则 lp.goto 的同文档导航会被浏览器吞掉，读到的是上一页。
  const gotoRoute = async (hash) => {
    await lp.evaluate((h) => {
      window.location.hash = h
    }, hash)
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 100))
      const ok = await lp.evaluate((h) => window.location.hash === h, hash)
      if (ok) break
    }
    await new Promise((r) => setTimeout(r, 400))
  }
  /** 等页面上出现某段文字（登录成功会自己跳走，固定 sleep 会读到上一页）。 */
  const waitText = async (needle, timeoutMs = 6000) => {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      const t = await lp.evaluate(() => document.body.innerText)
      if (t.includes(needle)) return t
      await new Promise((r) => setTimeout(r, 200))
    }
    return await lp.evaluate(() => document.body.innerText)
  }
  await gotoRoute('#/accounts/add?provider=trae')
  const started = await lp.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === '开始登录')
    if (!btn) return false
    btn.click()
    return true
  })
  if (!started) problems.push('[login] Trae 页找不到「开始登录」')
  const loopText = await waitText('提交回调链接')
  if (!/授权完要把地址粘回来/.test(loopText)) problems.push(`[login] Trae 没给「粘回调」的说明 :: ${loopText.slice(0, 160).replace(/\n/g, '|')}`)
  if (!/oauth\/callback|127\.0\.0\.1/.test(loopText)) problems.push('[login] Trae 没提示回调落在 127.0.0.1')
  const typed = await lp.evaluate(() => {
    const input = document.querySelector('input[placeholder*="127.0.0.1"]')
    if (!input) return false
    input.focus()
    return true
  })
  if (typed) await lp.keyboard.type('http://127.0.0.1:9100/authorize?code=mock-code&state=mock', { delay: 1 })
  await new Promise((r) => setTimeout(r, 200))
  const submitted = await lp.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('提交回调链接'))
    if (!btn) return false
    btn.click()
    return true
  })
  if (!submitted) problems.push('[login] 找不到「提交回调链接」')
  const afterSubmit = await waitText('回调已提交')
  if (!/回调已提交|登录成功/.test(afterSubmit)) problems.push('[login] 提交回调后没有反馈')
  await lp.screenshot({ path: fileURLToPath(new URL('login-loopback.png', SHOTS)), fullPage: true })

  // 提交回调之后这轮登录会真的收口并自己跳去账号页 —— 必须等它落定再切下一家，
  // 否则它的 replace 会把后面的 hash 导航顶回去（冒烟踩过）。
  await waitText('本机保险箱', 12_000)

  await gotoRoute('#/accounts/add?provider=raccoon')
  await waitText('Raccoon（商汤）')
  await lp.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === '开始登录')
    btn?.click()
  })
  const localText = await waitText('开始登录')
  if (!/这个登录页只在电脑上/.test(localText)) problems.push(`[login] Raccoon 没给说明 :: ${localText.slice(0, 200).replace(/\n/g, '|')}`)
  await lp.screenshot({ path: fileURLToPath(new URL('login-local-page.png', SHOTS)), fullPage: true })


  // ---- 登录方式总览：35 家矩阵能开、能筛、能跳去添加 ----
  await gotoRoute('#/login-guide')
  const guideText = await waitText('登录方式总览')
  if (!/35/.test(guideText)) problems.push(`[guide] 没显示 35 :: ${guideText.slice(0, 200).replace(/\n/g, '|')}`)
  const rowCount = await lp.evaluate(() => document.querySelectorAll('.list .row').length)
  if (rowCount < 30) problems.push(`[guide] 矩阵只渲染了 ${rowCount} 行`)
  const opened = await lp.evaluate(() => {
    const btn = [...document.querySelectorAll('.rowhead')].find((b) => (b.textContent ?? '').includes('CodeArts'))
    if (!btn) return false
    btn.click()
    return true
  })
  if (!opened) problems.push('[guide] 点不开 CodeArts 那一行')
  await new Promise((r) => setTimeout(r, 300))
  const openedText = await lp.evaluate(() => document.body.innerText)
  if (!/127\.0\.0\.1/.test(openedText)) problems.push('[guide] 展开后没说明回调落在 127.0.0.1')
  await lp.screenshot({ path: fileURLToPath(new URL('login-guide.png', SHOTS)), fullPage: true })

  // ---- 本机签到：Trae 凭据存手机 → 签到页直接签（Web 端跨域必失败，只验流程与文案）----
  await gotoRoute('#/accounts/add?provider=trae')
  await waitText('TRAE')
  const ckCard = await lp.evaluate(() => document.body.innerText.includes('本机签到（不用 Hub）'))
  if (!ckCard) problems.push('[checkin] Trae 添加页没出现本机签到卡片')
  await lp.screenshot({ path: fileURLToPath(new URL('add-local-checkin.png', SHOTS)), fullPage: true })
  await lp.type('.card.ck input', 'eyJhbGciOiJIUzI1NiJ9.smoke.token')
  const savedCred = await lp.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('存到手机（本机签到用）'))
    if (!btn) return false
    btn.click()
    return true
  })
  if (!savedCred) problems.push('[checkin] 找不到「存到手机（本机签到用）」')
  await new Promise((r) => setTimeout(r, 1500))
  const ckText = await lp.evaluate(() => document.body.innerText)
  if (!/本机签到（不用连接 Hub|本机签到（不用连 Hub）/.test(ckText)) problems.push('[checkin] 签到页没出现本机签到区')
  if (!/Trae/.test(ckText)) problems.push('[checkin] 本机签到区没列出 Trae 那条')
  await lp.screenshot({ path: fileURLToPath(new URL('local-checkin.png', SHOTS)), fullPage: true })

  const ranLocal = await lp.evaluate(() => {
    const li = [...document.querySelectorAll('.card.local li')].pop()
    const btn = li?.querySelector('button')
    if (!btn) return false
    btn.click()
    return true
  })
  if (!ranLocal) problems.push('[checkin] 本机签到条目没有「签到」按钮')
  await new Promise((r) => setTimeout(r, 2500))
  const ranText = await lp.evaluate(() => document.body.innerText)
  if (!/失败|错误|超时|网络|已签/.test(ranText)) problems.push('[checkin] 本机签到点了没有任何结果文案')
  await lp.screenshot({ path: fileURLToPath(new URL('local-checkin-result.png', SHOTS)), fullPage: true })

  await lp.close()
  await page.bringToFront()

  // ---- 断网态：不填地址也要能进「账号」并把凭据存手机 ----
  // ⚠️ 必须开**新页面**：page 上挂着「注入 baseUrl」的 init script，重载会把它写回去。
  await page.bringToFront()
  const offlinePage = await browser.newPage()
  await offlinePage.bringToFront()
  await offlinePage.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  offlinePage.on('console', (m) => {
    if (m.type() === 'error') problems.push(`[console:offline] ${m.text()}`)
  })
  offlinePage.on('pageerror', (e) => problems.push(`[pageerror:offline] ${e.message}`))
  await offlinePage.goto(`${BASE}/#/overview`, { waitUntil: 'networkidle2' })
  await offlinePage.evaluate(() => {
    localStorage.removeItem('CapacitorStorage.hub.baseUrl')
    localStorage.removeItem('CapacitorStorage.hub.apiKey')
    localStorage.setItem('CapacitorStorage.ui.offlineBrowse', '1')
  })
  await offlinePage.reload({ waitUntil: 'networkidle2' })
  await offlinePage.goto(`${BASE}/#/accounts`, { waitUntil: 'networkidle2' })
  await new Promise((r) => setTimeout(r, 800))
  const offlineText = await offlinePage.evaluate(() => document.body.innerText)
  if (!/离线/.test(offlineText)) problems.push('[offline] 底部没显示离线条')
  if (!/本机保险箱/.test(offlineText)) problems.push('[offline] 离线时看不到本机保险箱')
  if (!/存一个账号到手机/.test(offlineText)) problems.push('[offline] 离线时没有「存一个账号到手机」入口')
  await offlinePage.screenshot({ path: fileURLToPath(new URL('offline-vault.png', SHOTS)), fullPage: true })
} finally {
  await browser.close()
  mock.kill('SIGTERM')
}

if (problems.length) {
  console.error(`\n✗ ${problems.length} 个问题：`)
  for (const p of problems) console.error('  - ' + p)
  process.exit(1)
}
console.log(`\n✓ ${ROUTES.length} 个页面渲染正常，截图在 apps/mobile/shots/`)
