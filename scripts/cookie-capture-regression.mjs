// 抓 Cookie 链路回归测试（离线运行，不访问任何第三方网站，测完自清理临时文件）
// 运行：node scripts/cookie-capture-regression.mjs
import { build } from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PROJ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aicenter-cookie-reg-'))
let failed = 0
const assert = (cond, msg) => {
  if (cond) console.log('PASS:', msg)
  else { failed += 1; console.error('FAIL:', msg) }
}

try {
  const store = new Map()
  globalThis.__cookieStore = store
  fs.writeFileSync(path.join(TMP, 'prefs.mjs'), `
export const Preferences = {
  async get({key}) { return { value: globalThis.__cookieStore.has(key) ? globalThis.__cookieStore.get(key) : null } },
  async set({key,value}) { globalThis.__cookieStore.set(key, value) },
  async remove({key}) { globalThis.__cookieStore.delete(key) },
}`)
  fs.writeFileSync(path.join(TMP, 'cap.mjs'), `
export function registerPlugin() { return new Proxy({}, { get: () => async () => ({ ok: false }) }) }
export const Capacitor = { isNativePlatform: () => false, getPlatform: () => 'web' }
export const CapacitorHttp = { async request() { return { status: 200, data: '{}' } } }`)

  const entry = `
    export * as vault from './src/api/vault.ts'
    export { credFor } from './src/api/provider-alias.ts'
    export { captureSecret } from './src/api/login-capture.ts'
  `
  for (const tag of ['b1', 'b2']) {
    await build({
      stdin: { contents: entry, resolveDir: PROJ, loader: 'ts' },
      bundle: true, format: 'esm', platform: 'node',
      outfile: path.join(TMP, `${tag}.mjs`),
      plugins: [{
        name: 'mocks',
        setup(b) {
          b.onResolve({ filter: /^@capacitor\/preferences$/ }, () => ({ path: path.join(TMP, 'prefs.mjs') }))
          b.onResolve({ filter: /^@capacitor\/core$/ }, () => ({ path: path.join(TMP, 'cap.mjs') }))
          b.onResolve({ filter: /^@capacitor\// }, () => ({ path: path.join(TMP, 'cap.mjs') }))
        },
      }],
      logLevel: 'error',
    })
  }

  const m1 = await import(pathToFileURL(path.join(TMP, 'b1.mjs')).href)
  const { vault } = m1
  const { credFor, captureSecret } = m1

  // 1. credFor 裸 Cookie 解析（审查 #2 硬伤）
  let c = credFor('sessionid=abcdef123456; sessionid_ss=xyz987654321')
  assert(c.cookie === 'sessionid=abcdef123456; sessionid_ss=xyz987654321' && !c.token, 'credFor 裸 Cookie 串进 cookie 字段，不再塞进 token')
  c = credFor('loomy_session=abcdef123456')
  assert(c.cookie === 'loomy_session=abcdef123456' && !c.token, 'credFor 单对 name=value 识别为 Cookie')
  c = credFor('Cookie: a=123456; b=234567')
  assert(c.cookie === 'a=123456; b=234567', 'credFor 兼容 Cookie: 前缀')
  c = credFor('dt-1234567890abcdef123456')
  assert(c.token === 'dt-1234567890abcdef123456' && !c.cookie, 'credFor dt- 裸 token 仍识别为 token')
  c = credFor('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart')
  assert(!!c.token && !c.cookie, 'credFor JWT 不被误判成 Cookie')

  // 2. captureSecret 令牌白名单与形状校验（审查 #10）
  const cookie = 'k1=1234567890'
  const junkKeys = ['oauth_state', 'token_expires_at', 'access_token_exp', 'auth_client_id', 'state', 'client_id']
  let junkRejected = true
  for (const k of junkKeys) {
    const out = captureSecret({ cookie, token: `${k}\u0001abcdefghijklmnopqrstuvwx` })
    if (out !== cookie) junkRejected = false
  }
  assert(junkRejected, 'captureSecret 拒绝 oauth_state/_exp/client_id/state 等伪 token 键')
  assert(captureSecret({ cookie, token: '_token\u0001179999999999' }) === cookie, 'captureSecret 拒绝纯数字时间戳值')
  const mmSecret = captureSecret({ cookie, token: '_token\u0001mmoat_abcdefghij1234567890' })
  const mmCred = credFor(mmSecret)
  assert(mmCred.cookie === cookie && mmCred.token === 'mmoat_abcdefghij1234567890', 'captureSecret + credFor 同出 cookie 与 token（MiniMax _token → token）')
  const lkSecret = captureSecret({ cookie, token: 'access_token\u0001abcdef1234567890abcdef' })
  const lkCred = credFor(lkSecret)
  assert(lkCred.cookie === cookie && lkCred.token === 'abcdef1234567890abcdef', 'Loomy 链路 credFor 同时拿到 Cookie 与 access_token（Cookie 分支不再被跳过）')

  // 3. addVaultItem 去重与冷启动一致（审查：重复入库重启悄悄消失 + 草稿互吞）
  await vault.importVaultItems([], 'replace')
  await vault.addVaultItem({ provider: 'loomy', kind: 'cookie', secret: 's=123456789', note: '第一次' })
  await vault.addVaultItem({ provider: 'loomy', kind: 'cookie', secret: 's=123456789', note: '第二次' })
  assert(vault.vaultItems.value.length === 1 && vault.vaultItems.value[0].note.includes('第二次'), '同渠道同凭据重复入库当场合并为 1 条')
  await vault.addVaultItem({ provider: 'doubao', kind: 'draft', secret: '', note: '草稿A' })
  await vault.addVaultItem({ provider: 'doubao', kind: 'draft', secret: '', note: '草稿B' })
  assert(vault.vaultItems.value.length === 3, '同渠道两个空 secret 草稿当场都保留')
  // 模块级缓存冷启动：清掉内存缓存再重新加载（模拟重启后 migrateItems 规范化）
  vault.resetVaultCacheForTest?.()
  // 直接重新 import 一个未缓存实例（b2）共享同一 Preferences store，但 store 里的密文由真实保险箱加解密函数处理 ——
  // 这里直接用 loadVault 前清模块内缓存不可行时，改用验证 migrate 持久化结果的方式：检查持久化密文解密后含 3 条且再 normalize 一次不丢
  const rawItems = await vault.loadVault()
  assert(rawItems.length === 3, '重读保险箱后 3 条记录均在（1 合并 + 2 草稿）')
  const m2 = await import(pathToFileURL(path.join(TMP, 'b2.mjs')).href)
  const items2 = await m2.vault.loadVault()
  assert(items2.length === 3 && items2.filter((x) => x.provider === 'doubao' && x.kind === 'draft').length === 2, '冷启动新模块实例重载后 2 条草稿仍不互吞、总数不变')

  // 4. 静态检查桥接与推送代码标记
  const pluginJava = fs.readFileSync(path.join(PROJ, 'android/app/src/main/java/dev/aicenter/mobile/LoginCapturePlugin.java'), 'utf8')
  assert(pluginJava.includes('ret.put("token", o.optString("token", ""))') && pluginJava.includes('ret.put("weak", o.optBoolean("weak", false))'), 'LoginCapturePlugin 回传 token 与 weak')
  const vaultSrc = fs.readFileSync(path.join(PROJ, 'src/api/vault.ts'), 'utf8')
  assert(!vaultSrc.includes("await rpc(spec.method, { [spec.field]: item.secret })"), 'pushOne 不再把 item.secret（可能是 JSON）直接当 Cookie 推送')

  // 5. 真 JDK 执行 Java 正则（required 精确匹配 / AUTH_NAME / NOISE_NAME / NON_AUTH_NAME）
  const actJava = fs.readFileSync(path.join(PROJ, 'android/app/src/main/java/dev/aicenter/mobile/LoginCaptureActivity.java'), 'utf8')
  const grabPat = (name) => {
    const m = actJava.match(new RegExp('Pattern\\s+' + name + '\\s*=\\s*Pattern\\.compile\\(\\s*"([^"]+)"'))
    if (!m) throw new Error('未找到正则 ' + name)
    return m[1]
  }
  assert(!actJava.includes('boolean longWait'), '原生 Java 已彻底移除 longWait 时间兜底变量')
  assert(!actJava.includes('登完 12 秒内也会兜底保存') && !actJava.includes('兜底保存）'), '原生状态栏无残留超时兜底文案')
  assert(actJava.includes('MIXED_CONTENT_NEVER_ALLOW'), '登录 WebView 混合内容已收紧为 NEVER_ALLOW')

  const javaDir = path.join(TMP, 'jtest')
  fs.mkdirSync(javaDir)
  fs.writeFileSync(path.join(javaDir, 'PatTest.java'), `
import java.util.*;
import java.util.regex.Pattern;
public class PatTest {
  static final Pattern AUTH_NAME = Pattern.compile(${JSON.stringify(grabPat('AUTH_NAME'))});
  static final Pattern NOISE_NAME = Pattern.compile(${JSON.stringify(grabPat('NOISE_NAME'))});
  static final Pattern NON_AUTH_NAME = Pattern.compile(${JSON.stringify(grabPat('NON_AUTH_NAME'))});
  static Map<String,String> pairs(String c) {
    Map<String,String> m = new LinkedHashMap<>();
    for (String part : c.split(";")) { String p=part.trim(); int eq=p.indexOf('='); if(eq>0) m.put(p.substring(0,eq).trim(), p.substring(eq+1).trim()); }
    return m;
  }
  static boolean authLike(String cookie) {
    for (Map.Entry<String,String> e : pairs(cookie).entrySet()) {
      String n=e.getKey(), v=e.getValue();
      if (v.length()<8 || NOISE_NAME.matcher(n).matches() || NON_AUTH_NAME.matcher(n).matches()) continue;
      if (AUTH_NAME.matcher(n).matches()) return true;
    }
    return false;
  }
  static boolean required(String cookie, String req) {
    Map<String,String> lower = new HashMap<>();
    for (Map.Entry<String,String> e : pairs(cookie).entrySet()) lower.put(e.getKey().toLowerCase(Locale.ROOT), e.getValue());
    String v = lower.get(req.toLowerCase(Locale.ROOT));
    return v != null && v.trim().length() >= 4;
  }
  public static void main(String[] a) {
    System.out.println("SESSION_EMPTY=" + required("SESSION_ID=", "SESSION_ID"));
    System.out.println("SUFFIX_HIT=" + required("sessionid_ss=abcdef12", "sessionid"));
    System.out.println("VALUE_HIT=" + required("foo=xsessionid999", "sessionid"));
    System.out.println("EXACT_OK=" + required("foo=1; SessionID=abcdef12", "sessionid"));
    System.out.println("JSESSIONID=" + authLike("JSESSIONID=abcdefghijklmno1234"));
    System.out.println("PHPSESSID=" + authLike("PHPSESSID=abcdefghijklmno1234"));
    System.out.println("XSRF=" + authLike("XSRF-TOKEN=abcdefghijklmno1234"));
    System.out.println("LOGINTYPE=" + authLike("login_type=password"));
    System.out.println("REALTOKEN=" + authLike("auth_token=abcdefghijklmno1234"));
    System.out.println("GA_NOISE=" + ((NOISE_NAME.matcher("_ga").matches() && NOISE_NAME.matcher("_ga_1ABC").matches()) ? "true" : "false"));
  }
}`)
  const JAVA_HOME = process.env.JAVA_HOME && fs.existsSync(path.join(process.env.JAVA_HOME, 'bin/javac')) ? process.env.JAVA_HOME : ''
  const javacBin = JAVA_HOME ? path.join(JAVA_HOME, 'bin/javac') : 'javac'
  const javaBin = JAVA_HOME ? path.join(JAVA_HOME, 'bin/java') : 'java'
  execFileSync(javacBin, ['-encoding', 'UTF-8', 'PatTest.java'], { cwd: javaDir, stdio: 'pipe' })
  const out = execFileSync(javaBin, ['-Dfile.encoding=UTF-8', '-cp', javaDir, 'PatTest'], { encoding: 'utf8' })
  const kv = Object.fromEntries(out.trim().split('\n').map((l) => l.trim().split('=')))
  assert(kv.SESSION_EMPTY === 'false', 'required：SESSION_ID= 空值不算登录')
  assert(kv.SUFFIX_HIT === 'false' && kv.VALUE_HIT === 'false', 'required：sessionid_ss / 值里含 sessionid 不顶替 sessionid')
  assert(kv.EXACT_OK === 'true', 'required：精确同名忽略大小写且值非空命中')
  assert(kv.JSESSIONID === 'false' && kv.PHPSESSID === 'false' && kv.XSRF === 'false' && kv.LOGINTYPE === 'false', 'AUTH_NAME：JSESSIONID/PHPSESSID/XSRF/login_type 不再误判登录态')
  assert(kv.REALTOKEN === 'true' && kv.GA_NOISE === 'true', 'AUTH_NAME：真 token 名可识别、_ga 噪声可排除')

  // 6. 真实 PROBE_JS 在模拟可见 DOM 下运行（审查 #5 #10）
  const startIdx = actJava.indexOf('private static final String PROBE_JS_TEMPLATE =')
  const endIdx = actJava.indexOf('private static final Pattern AUTH_NAME')
  const seg = actJava.slice(startIdx, endIdx)
  const strs = [...seg.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((m) => JSON.parse(`"${m[1]}"`))
  // 去掉前缀片段（第一段是赋值前没有字面量，上面正则可精确只抓字符串字面量）
  const template = strs.join('')
  const probeJs = template.replace('__TOKEN_KEYS__', JSON.stringify(['_token', 'access_token', 'token']))

  function runProbe({ text = '', inputs = [], buttons = [], ls = {} }) {
    const mkEl = (o) => ({ type: 'text', placeholder: '', name: '', id: '', innerText: '', value: '', children: [], hidden: false, ...o, getClientRects() { return this.hidden ? [] : [{}] } })
    const els = [
      ...inputs.map((i) => mkEl({ tag: 'input', ...i })),
      ...buttons.map((b) => mkEl({ tag: 'button', innerText: typeof b === 'string' ? b : b.text, hidden: typeof b === 'object' && !!b.hidden })),
    ]
    const storeObj = (obj) => ({
      get length() { return Object.keys(obj).length },
      key(i) { return Object.keys(obj)[i] ?? null },
      getItem(k) { return Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : null },
    })
    const document = {
      body: { innerText: text },
      querySelectorAll(sel) {
        if (sel.startsWith('input')) return els.filter((e) => e.tag === 'input' && (!sel.includes('type=') || sel.includes(`type="${e.type}"`) || (sel.includes('input[type="button"]') && e.type === 'button')))
        return els.filter((e) => e.tag === 'button')
      },
    }
    // 让 input[type=button]/submit 选择器能按类型匹配到
    document.querySelectorAll = (sel) => {
      if (sel === 'input') return els.filter((e) => e.tag === 'input')
      return els.filter((e) => e.tag === 'button')
    }
    const sandbox = { document, window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }), localStorage: storeObj(ls), sessionStorage: storeObj({}) }, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) }
    sandbox.window.document = document
    const r = JSON.parse(vm.runInNewContext(probeJs, sandbox))
    return r
  }

  let p = runProbe({ text: 'Loomy 登录个人中心 欢迎使用 Loomy，登录将自动注册 阅读并同意《隐私政策》《用户协议》', inputs: [{ placeholder: '请输入手机号' }], buttons: ['获取验证码'] })
  assert(p.f === true && p.l === false, 'PROBE_JS：Loomy 登录页判为登录表单 f=true')

  p = runProbe({ text: '欢迎回来 微信扫码 获取短信 下一步 《用户协议》与《隐私政策》', inputs: [{ placeholder: '手机号' }], buttons: ['获取短信', '下一步'] })
  assert(p.f === true, 'PROBE_JS：欢迎回来/获取短信/placeholder仅手机号 的中文登录页不再漏判')

  p = runProbe({ text: 'Welcome back  By continuing you agree to the Terms', buttons: ['Continue with Google', 'Continue'] })
  assert(p.f === true, 'PROBE_JS：Welcome back + Continue with Google 英文登录首步不再漏判')

  p = runProbe({ text: '控制台 登录后可在个人中心查看积分 页脚 Login 退出登录', buttons: ['退出登录'] })
  assert(p.f === false && p.l === true, 'PROBE_JS：已登录页含「登录后」帮助文案和页脚 Login 不再误伤为登录表单')

  p = runProbe({ text: '工作台 退出登录', inputs: [{ placeholder: '请输入手机号', hidden: true }], buttons: [{ text: '获取验证码', hidden: true }] })
  assert(p.f === false && p.l === true, 'PROBE_JS：隐藏的登录弹窗 DOM 不再压掉已登录状态')

  p = runProbe({ text: '个人中心 退出登录', ls: { auth_client_id: 'client-1234567890abcdefg', oauth_state: 'state-1234567890abcdefgh', token_expires_at: '1799999999999', _token: 'mmoat_realtoken1234567890' } })
  assert(p.t.startsWith('_token\u0001mmoat_realtoken1234567890'), 'PROBE_JS：优先取真 token，跳过 client_id/oauth_state/时间戳')

  p = runProbe({ text: '欢迎回来 获取短信', buttons: ['获取短信'], ls: { token_expires_at: '1799999999999', oauth_state: 'abcdef1234567890abcdef' } })
  assert(p.t === '', 'PROBE_JS：只有过期时间和 oauth_state 时返回空令牌')

  console.log(failed === 0 ? '\nALL COOKIE REGRESSION CHECKS PASSED' : `\n${failed} CHECKS FAILED`)
  process.exitCode = failed === 0 ? 0 : 1
} finally {
  fs.rmSync(TMP, { recursive: true, force: true })
}
