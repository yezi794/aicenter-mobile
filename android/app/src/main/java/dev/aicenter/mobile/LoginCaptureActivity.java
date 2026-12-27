package dev.aicenter.mobile;

import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeMap;
import java.util.regex.Pattern;

/**
 * 应用内登录采集（Cookie 范式）。
 *
 * 核心规则（吸收两轮外部审查结论，针对「没登完自动退出 / 旧会话冒充新登录」加固）：
 * 1) 绝不按时间兜底自动保存：删掉一切 longWait 超时自动退出；自动保存只认「精确 Cookie 名精确命中且值非空」
 *    或「页面无登录表单且有登录后铁证」，并且会话 Cookie / 令牌相对开页基线确实新增或变更
 *    （唯一例外：用户在开页弹窗里主动点了「沿用当前」）。
 * 2) 比较 fresh / 稳定性只看「过滤统计与风控 Cookie 后的会话 Cookie 快照 + 令牌」，剔除 _ga 等噪声，
 *    既不会被统计 Cookie 伪造 fresh，也不会因心跳 Cookie 刷新永远卡在「稳定中」。
 * 3) Cookie 读取/清理限定同一可注册域（siteRoot），startUrl 主机排最前，同名 Cookie 按 name 去重（先读到的赢），
 *    跨站 declared 不混入同一个 Cookie 头、也不连带清理别的站。
 * 4) 清 Cookie 同时清理当前页与重开页 origin 的 localStorage/sessionStorage，清理后以真实残余 Cookie 重建基线。
 * 5) localStorage 令牌只认白名单/严格键名与合法值形状（排除纯数字时间戳、URL、client_id、oauth_state、_exp），
 *    页面切换或当前目标站页面没再探到令牌时清掉旧值，不跨 origin 残留。
 */
public class LoginCaptureActivity extends AppCompatActivity {

    public static final String EXTRA_PROVIDER = "provider";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_START_URL = "startUrl";
    public static final String EXTRA_DOMAINS = "domains";
    public static final String EXTRA_REQUIRED = "required";
    public static final String EXTRA_GENERIC = "generic";
    /** true = 开页前静默清掉本次作用域内的 Cookie 与页面存储（「换个账号登」用）。 */
    public static final String EXTRA_CLEAR_BEFORE = "clearBefore";
    public static final String EXTRA_TOKEN_KEYS = "tokenKeys";

    private static final long POLL_MS = 600L;
    private static final long STABLE_EXACT_MS = 1800L;
    private static final long STABLE_GENERIC_MS = 3200L;
    /** 最多扩展到多少个同站主机。 */
    private static final int MAX_SCOPE_HOSTS = 12;
    /** 令牌分隔符（U+0001），前端按同一字符切分。 */
    private static final char SEP_CHAR = (char) 1;
    private static final String SEP = String.valueOf(SEP_CHAR);

    /**
     * 页面自证探针（占位 __TOKEN_KEYS__ 在运行时替换为 JSON 数组）：
     * - f：只依据「可见」输入框与可见短按钮文本 + 明确登录短语，绝不裸匹配「登录后」「Login」「个人中心」；
     * - p：是否存在可见密码框；
     * - l：非登录表单下，页面出现「退出登录/切换账号」或账号中心区块（个人中心/积分余额等）；
     * - t：优先按 tokenKeys 精确取 key，再按严格 token 键名匹配，过滤时间戳/URL/client_id/oauth_state/_exp。
     */
    private static final String PROBE_JS_TEMPLATE =
            "(function(){try{"
            + "var TK=__TOKEN_KEYS__;"
            + "function vis(e){if(!e)return false;try{var r=e.getClientRects();if(!r||!r.length)return false;"
            + "var s=window.getComputedStyle(e);return s.display!=='none'&&s.visibility!=='hidden';}catch(x){return false;}}"
            + "var allIn=Array.prototype.slice.call(document.querySelectorAll('input')).filter(function(e){"
            + "return vis(e)&&e.type!=='hidden'&&e.type!=='checkbox'&&e.type!=='radio'&&e.type!=='submit'&&e.type!=='button';});"
            + "var pwd=allIn.some(function(e){return e.type==='password';});"
            + "var fieldStr=allIn.map(function(e){return (e.placeholder||'')+' '+(e.name||'')+' '+(e.id||'');}).join(' ');"
            + "var inputForm=pwd||/(手机|手机号|验证码|密码|邮箱|phone|mobile|verification)/i.test(fieldStr);"
            + "var btnList=Array.prototype.slice.call(document.querySelectorAll('button,[role=\"button\"],input[type=\"button\"],input[type=\"submit\"]'))"
            + ".filter(function(e){if(!vis(e))return false;var t=(e.innerText||e.value||'').replace(/^\\s+|\\s+$/g,'');"
            + "return t.length>0&&t.length<=32&&e.children.length<=6;})"
            + ".map(function(e){return (e.innerText||e.value||'').replace(/^\\s+|\\s+$/g,'');});"
            + "var bt=btnList.join(' | ');"
            + "var btnStrong=/(获取验证码|获取短信|发送验证码|重新获取|重新发送|重发验证码|扫码登录|微信扫码|密码登录|验证码登录|手机号登录|一键登录|登录个人中心|Continue with|Send code|Get code|Sign in with)/i.test(bt);"
            + "var btnPlain=btnList.some(function(x){return /^(登录|登 录|Sign in|Log in|Login|下一步|Continue)$/i.test(x);});"
            + "var b=document.body?document.body.innerText:'';"
            + "var phraseForm=/(登录个人中心|登录后自动注册|请输入手机号|输入手机号|手机号验证码登录|Sign in to|Log in to|Sign in with|Continue with)/i.test(b);"
            + "var agree=/(阅读并同意|登录即代表|登录视为同意)/.test(b)&&/(用户协议|隐私政策)/.test(b)&&(inputForm||btnPlain||btnStrong);"
            + "var welcome=/(欢迎回来|Welcome back)/i.test(b)&&(inputForm||btnPlain);"
            + "var f=inputForm||btnStrong||phraseForm||agree||welcome;"
            + "var iron=/(退出登录|退出账号|切换账号|注销登录|注销账号|退出当前账号|Sign out|Log out|Logout)/i.test(b);"
            + "var area=/(个人中心|我的积分|积分余额|积分与用量|用量统计)/.test(b);"
            + "var l=!f&&(iron||area);"
            + "var r={f:f,p:pwd,l:l,t:''};"
            + "function badK(k){return /(expire|_exp|timestamp|client_?id|oauth_state|^state$|_state$|csrf|xsrf|nonce|redirect|callback|fingerprint|user_?id|username|email|phone|avatar)/i.test(k);}"
            + "function badV(v){return !v||v.length<16||v.length>4096||/^[0-9]+$/.test(v)||/^https?:/i.test(v)||v.charAt(0)==='{'||v.charAt(0)==='['||/^(true|false|null)$/i.test(v);}"
            + "var stores=[];try{stores.push(window.localStorage);}catch(e){}try{stores.push(window.sessionStorage);}catch(e){}"
            + "var found=[];"
            + "for(var si=0;si<stores.length;si++){var st=stores[si];if(!st)continue;"
            + "for(var ti=0;ti<TK.length;ti++){var k=String(TK[ti]||'');if(!k||badK(k))continue;"
            + "try{var v=st.getItem(k)||'';if(!badV(v))found.push({k:k,v:v,s:3});}catch(e){}}"
            + "var goodK=/(^|[_.-])(access_?token|id_?token|token|_token|jwt|auth_?token|session_?token)([_.-]|$)/i;"
            + "var prio=/(access_?token|_token|^token$|id_?token|jwt)/i;"
            + "for(var i=0;i<st.length;i++){var key=st.key(i)||'';if(badK(key)||!goodK.test(key))continue;"
            + "try{var val=st.getItem(key)||'';if(!badV(val))found.push({k:key,v:val,s:prio.test(key)?2:1});}catch(e){}}}"
            + "found.sort(function(a,b){return b.s-a.s;});"
            + "if(found.length){r.t=found[0].k+String.fromCharCode(1)+found[0].v;}"
            + "return JSON.stringify(r);}catch(e){return '';}})()";

    private static final Pattern AUTH_NAME = Pattern.compile(
            "(?i).*(token|session|sessid|sess|-sid|sid$|auth|ticket|jwt|bduss|passport|sso|secret|credential).*");
    /** 统计/埋点/风控 Cookie：不参与 fresh 与稳定性比较，也不算登录态。 */
    private static final Pattern NOISE_NAME = Pattern.compile(
            "(?i)^(_ga.*|_gid|_gat.*|_clck|_clsk|hmaccount|hm_lvt.*|hm_id|__utm.*|utm_.*|cf_clearance|cf_chl.*|sensorsdata.*|sa_jssdk_.*|cna|isg|tfstk|l|__auc|__asc|track.*|.*_track|traceid)$");
    /** CSRF/预登录匿名会话/登录方式标记：不算登录态证据（但照常收集进 Cookie 头发给服务端）。 */
    private static final Pattern NON_AUTH_NAME = Pattern.compile(
            "(?i)(.*csrf.*|.*xsrf.*|^oauth_state$|^state$|.*_state$|^login_(type|scene|redirect)$|^client_?id.*|.*expires?.*|^device_?id$|^(jsessionid|phpsessid)$)");

    private static final Set<String> TWO_LEVEL_SUFFIX = new LinkedHashSet<>(Arrays.asList(
            "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
            "co.jp", "ne.jp", "or.jp", "ac.jp", "com.hk", "org.hk", "net.hk", "com.tw", "org.tw",
            "com.sg", "net.sg", "com.my", "co.kr", "or.kr", "com.au", "net.au", "org.au", "com.br",
            "co.in", "net.in", "org.in", "co.uk", "org.uk", "ac.uk", "co.kr",
            "co.id", "or.id", "ac.id", "co.th", "com.tr", "co.nz", "co.il", "co.za", "com.pl",
            "com.ph", "com.co", "co.in",
            "github.io", "vercel.app", "workers.dev", "pages.dev", "netlify.app", "web.app",
            "herokuapp.com", "appspot.com"));

    private WebView webView;
    private TextView status;
    private TextView autoBtn;
    private ArrayList<String> declared = new ArrayList<>();
    private ArrayList<String> required = new ArrayList<>();
    private ArrayList<String> tokenKeys = new ArrayList<>();
    private final Set<String> visitedHosts = new LinkedHashSet<>();
    /** 每个主机访问过的非根路径，用来补读 Path=/api 之类非根 Path Cookie 与辅助按 Path 清理。 */
    private final Map<String, Set<String>> visitedPaths = new LinkedHashMap<>();
    private String siteRoot = "";
    private String startHost = "";
    private boolean generic = false;
    private String provider = "";
    private String startUrl = "";
    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean finished = false;
    private boolean finishScheduled = false;
    private boolean manualConfirmed = false;
    private boolean pageFinished = false;
    private long stableSince = 0L;
    private String stableSessionSnap = "";
    private boolean autoSave = true;
    /** 开页/清理后的会话 Cookie 基线（已剔除统计 Cookie）。 */
    private Map<String, String> baselineSession = new LinkedHashMap<>();
    private Map<String, String> baselineAllLower = new LinkedHashMap<>();
    private String baselineToken = "";
    private boolean reusedExisting = false;
    private boolean pageLoggedIn = false;
    private boolean passwordForm = false;
    private boolean loginForm = false;
    private String pageToken = "";
    private long lastProbeAt = 0L;
    private boolean clearStorageOnNextFinish = false;

    private final Runnable autoFinishRunnable = new Runnable() {
        @Override
        public void run() {
            finishScheduled = false;
            if (finished || isFinishing()) return;
            if (isAutoEligibleNow()) finishWithResult(true);
        }
    };

    private final Runnable pollTask = new Runnable() {
        @Override
        public void run() {
            if (finished) return;
            refresh();
            handler.postDelayed(this, POLL_MS);
        }
    };

    @Override
    @SuppressWarnings("SetJavaScriptEnabled")
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Intent it = getIntent();
        provider = it.getStringExtra(EXTRA_PROVIDER);
        String title = it.getStringExtra(EXTRA_TITLE);
        startUrl = it.getStringExtra(EXTRA_START_URL);
        ArrayList<String> d = it.getStringArrayListExtra(EXTRA_DOMAINS);
        ArrayList<String> r = it.getStringArrayListExtra(EXTRA_REQUIRED);
        ArrayList<String> tk = it.getStringArrayListExtra(EXTRA_TOKEN_KEYS);
        if (d != null) declared = d;
        if (r != null) required = r;
        if (tk != null) tokenKeys = tk;
        generic = it.getBooleanExtra(EXTRA_GENERIC, false) || required.isEmpty();
        boolean clearBefore = it.getBooleanExtra(EXTRA_CLEAR_BEFORE, false);
        if (provider == null) provider = "";
        if (startUrl == null) startUrl = "";
        siteRoot = siteRootOf(startUrl);
        startHost = hostOf(startUrl);
        if (siteRoot.isEmpty() && !startHost.isEmpty()) siteRoot = registrable(startHost);

        CookieManager.getInstance().setAcceptCookie(true);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#0F1115"));
        root.addView(buildToolbar(title == null || title.isEmpty() ? "登录" : title));

        status = new TextView(this);
        status.setText("等待登录…");
        status.setTextColor(Color.parseColor("#9AA4B8"));
        status.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        status.setPadding(dp(14), dp(7), dp(14), dp(7));
        status.setBackgroundColor(Color.parseColor("#12161F"));
        root.addView(status);

        webView = new WebView(this);
        webView.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        webView.setBackgroundColor(Color.parseColor("#0F1115"));
        root.addView(webView);
        setContentView(root);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        // 登录采集独立 WebView 不连本机 HTTP 网关，收紧混合内容（主 WebView 另保网关配置不动）
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(s.getUserAgentString().replace("; wv", ""));
        s.setSupportMultipleWindows(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture,
                                          Message resultMsg) {
                if (resultMsg == null) return false;
                final WebView child = new WebView(LoginCaptureActivity.this);
                final boolean[] dead = {false};
                final Runnable destroyChild = () -> {
                    if (dead[0]) return;
                    dead[0] = true;
                    try {
                        child.stopLoading();
                        child.setWebViewClient(null);
                        child.destroy();
                    } catch (Exception ignored) {
                    }
                };
                try {
                    WebSettings cs = child.getSettings();
                    cs.setJavaScriptEnabled(true);
                    cs.setDomStorageEnabled(true);
                    cs.setUserAgentString(s.getUserAgentString());
                    cs.setSupportMultipleWindows(false);
                    CookieManager.getInstance().setAcceptThirdPartyCookies(child, true);
                } catch (Exception ignored) {
                }
                child.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                        return routePopup(req.getUrl());
                    }

                    @Override
                    @SuppressWarnings("deprecation")
                    public boolean shouldOverrideUrlLoading(WebView v, String url) {
                        try {
                            return routePopup(Uri.parse(url));
                        } catch (Exception e) {
                            return false;
                        }
                    }

                    private boolean routePopup(Uri uri) {
                        if (uri == null) {
                            destroyChild.run();
                            return true;
                        }
                        String sc = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
                        rememberUrl(uri.toString());
                        if ("http".equals(sc) || "https".equals(sc)) {
                            // 在主 WebView 里走完整 OAuth 回跳（保留 window.opener 同页上下文连续性），随后销毁临时子 WebView
                            view.loadUrl(uri.toString());
                        } else {
                            openExternalScheme(uri);
                        }
                        destroyChild.run();
                        return true;
                    }
                });
                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(child);
                resultMsg.sendToTarget();
                return true;
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                rememberUrl(request.getUrl() != null ? request.getUrl().toString() : "");
                return handleScheme(request.getUrl());
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                rememberUrl(url);
                try {
                    return handleScheme(Uri.parse(url));
                } catch (Exception e) {
                    return false;
                }
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                pageFinished = false;
                stableSince = 0L;
                stableSessionSnap = "";
                pageLoggedIn = false;
                pageToken = "";
                cancelAutoFinish();
                rememberUrl(url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                pageFinished = true;
                rememberUrl(url);
                if (clearStorageOnNextFinish) {
                    clearWebStorageNow();
                    clearScopeCookies();
                    clearStorageOnNextFinish = false;
                    captureBaseline();
                    int left = countPairs(collectCookie());
                    if (left > 0) {
                        status.setText("已清理并重新记录 " + left + " 个残余旧 Cookie（不计作新登录）；继续完成新账号登录…");
                    }
                }
                probePage();
                refresh();
            }
        });

        go(clearBefore);
    }

    private void rememberUrl(String url) {
        if (url == null || url.isEmpty()) return;
        try {
            Uri u = Uri.parse(url);
            String h = u.getHost();
            if (h == null || h.isEmpty() || h.length() < 3) return;
            h = h.toLowerCase(Locale.ROOT);
            if (visitedHosts.size() < 40) visitedHosts.add(h);
            String p = u.getPath();
            if (p != null && p.length() > 1 && p.length() < 120) {
                Set<String> ps = visitedPaths.get(h);
                if (ps == null) {
                    ps = new LinkedHashSet<>();
                    if (visitedPaths.size() < 20) visitedPaths.put(h, ps);
                }
                if (ps != null && ps.size() < 20) ps.add(p);
            }
        } catch (Exception ignored) {
        }
    }

    private void openExternalScheme(Uri uri) {
        String sc = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        try {
            Intent intent = "intent".equals(sc)
                    ? Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
                    : new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            intent.setComponent(null);
            startActivity(intent);
        } catch (Exception ex) {
            Toast.makeText(this, "本机没有能处理这个跳转的应用，改用账号密码或验证码登录", Toast.LENGTH_LONG).show();
        }
    }

    /** 普通 http/https 留在 WebView；127.0.0.1 回调给明确指引；自定义 scheme 若带回 token 则就地接住。 */
    private boolean handleScheme(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if ("http".equals(scheme) || "https".equals(scheme)) {
            String h = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
            if (isLoopbackHost(h) && uri.toString().contains("code=")) {
                new AlertDialog.Builder(this)
                        .setTitle("这是电脑端本地回调地址")
                        .setMessage("链接指向 " + h + "（127.0.0.1 本机回环），一般是桌面客户端的 OAuth 回调。"
                                + "在手机上直接打开只会连手机自己并报「连接被拒绝」。\n\n"
                                + "建议改用页面里的「手机验证码 / 账号密码 / 扫码」方式登录进个人中心，再点右上角「完成」。")
                        .setPositiveButton("知道了", null)
                        .setCancelable(true)
                        .show();
                return true;
            }
            return false;
        }
        // 自定义 scheme：先看 fragment/query 里有没有直接带回 access_token/token（OAuth 隐式回调）
        String tokenVal = extractParam(uri.getFragment(), "access_token");
        String tokenKey = "access_token";
        if (tokenVal == null) {
            tokenVal = extractParam(uri.getFragment(), "token");
            tokenKey = "token";
        }
        if (tokenVal == null) {
            String q = uri.getQueryParameter("access_token");
            if (q != null) { tokenVal = q; tokenKey = "access_token"; }
        }
        if (tokenVal == null) {
            String q = uri.getQueryParameter("token");
            if (q != null) { tokenVal = q; tokenKey = "token"; }
        }
        if (tokenVal != null && isPlausibleTokenValue(tokenVal)) {
            pageToken = tokenKey + SEP + tokenVal;
            Toast.makeText(this, "已从登录跳转链接中拿到令牌，点右上角「完成」保存", Toast.LENGTH_LONG).show();
            refresh();
            return true;
        }
        try {
            Intent intent = "intent".equals(scheme)
                    ? Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
                    : new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            intent.setComponent(null);
            startActivity(intent);
            return true;
        } catch (Exception ex) {
            try {
                if ("intent".equals(scheme)) {
                    String fallback = Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
                            .getStringExtra("browser_fallback_url");
                    if (fallback != null && (fallback.startsWith("https://") || fallback.startsWith("http://"))) {
                        webView.loadUrl(fallback);
                        return true;
                    }
                }
            } catch (Exception ignored) {
            }
            Toast.makeText(this, "本机没有能处理这个跳转的应用，改用账号密码或验证码登录", Toast.LENGTH_LONG).show();
            return true;
        }
    }

    private static String extractParam(String frag, String name) {
        if (frag == null || frag.isEmpty()) return null;
        for (String part : frag.split("&")) {
            int eq = part.indexOf('=');
            if (eq <= 0) continue;
            String k = part.substring(0, eq);
            if (k.equals(name) || k.endsWith("." + name)) {
                String v = part.substring(eq + 1);
                try {
                    return Uri.decode(v);
                } catch (Exception e) {
                    return v;
                }
            }
        }
        return null;
    }

    /**
     * 进页面前的「旧会话体检」。
     */
    private void go(boolean clearBefore) {
        captureBaseline();
        if (clearBefore) {
            doClearAndReopen("已清掉旧 Cookie 并准备重开登录页…");
            return;
        }
        if (!baselineCookieText().isEmpty()) {
            new AlertDialog.Builder(this)
                    .setTitle("这个站点已经登录过")
                    .setMessage("进页前就检测到 " + countPairs(collectCookie()) + " 个 Cookie"
                            + (hasAuthLikeCookie() ? "（其中有疑似登录态字段）" : "")
                            + "。\n\n如果那是别的账号或旧会话，建议「清掉重新登录」，否则保存下来的可能不是你现在要登的号。")
                    .setPositiveButton("清掉重新登录", (d, w) ->
                            doClearAndReopen("已清掉旧 Cookie，重新登录…"))
                    .setNegativeButton("沿用当前", (d, w) -> {
                        reusedExisting = true;
                        captureBaseline();
                        openPage();
                    })
                    .setNeutralButton("取消", (d, w) -> cancel())
                    .setCancelable(false)
                    .show();
        } else {
            openPage();
        }
    }

    private void doClearAndReopen(String message) {
        cancelAutoFinish();
        clearWebStorageNow();
        clearScopeCookies();
        clearStorageOnNextFinish = true;
        pageToken = "";
        baselineToken = "";
        pageLoggedIn = false;
        loginForm = false;
        passwordForm = false;
        reusedExisting = false;
        stableSince = 0L;
        stableSessionSnap = "";
        // 关键：基线记录清理后的真实残余，而不是硬置空（残余旧 Cookie 不会因此变成 fresh=true）
        captureBaseline();
        status.setText(message);
        if (!startUrl.isEmpty()) webView.loadUrl(startUrl);
        handler.removeCallbacks(pollTask);
        handler.postDelayed(pollTask, POLL_MS);
    }

    private void clearWebStorageNow() {
        if (webView == null || finished) return;
        try {
            webView.evaluateJavascript(
                    "(function(){try{localStorage.clear();}catch(e){}try{sessionStorage.clear();}catch(e){}return 1;})()",
                    null);
        } catch (Exception ignored) {
        }
    }

    private void openPage() {
        if (startUrl.isEmpty()) {
            Toast.makeText(this, "没有可打开的登录地址", Toast.LENGTH_SHORT).show();
            cancel();
            return;
        }
        webView.loadUrl(startUrl);
        handler.removeCallbacks(pollTask);
        handler.postDelayed(pollTask, POLL_MS);
    }

    private static String hostOf(String url) {
        if (url == null || url.isEmpty()) return "";
        try {
            String h = Uri.parse(url).getHost();
            return h == null ? "" : h.toLowerCase(Locale.ROOT);
        } catch (Exception e) {
            return "";
        }
    }

    /** 可注册域：a.b.example.com.cn → example.com.cn；IP 原样返回。 */
    private static String siteRootOf(String url) {
        return registrable(hostOf(url));
    }

    private static String registrable(String host) {
        if (host == null || host.isEmpty()) return "";
        String h = host.toLowerCase(Locale.ROOT);
        if (h.contains(":")) return h;
        if (h.matches("[0-9]+(\\.[0-9]+){3}")) return h;
        String[] p = h.split("\\.");
        if (p.length <= 2) return h;
        String last2 = p[p.length - 2] + "." + p[p.length - 1];
        if (TWO_LEVEL_SUFFIX.contains(last2) && p.length >= 3) {
            return p[p.length - 3] + "." + last2;
        }
        return last2;
    }

    private static boolean sameSite(String host, String root) {
        if (root == null || root.isEmpty() || host == null) return false;
        String h = host.toLowerCase(Locale.ROOT);
        String r = root.toLowerCase(Locale.ROOT);
        return h.equals(r) || h.endsWith("." + r);
    }

    /**
     * 本次读/清 Cookie 的主机集合：startUrl 主机排第一（同名 Cookie 优先取它的值），
     * 其余只收「同一可注册域」内的声明主机与访问过的同站子域；跨注册域声明不混进来。
     */
    private List<String> scopeHosts() {
        LinkedHashSet<String> hosts = new LinkedHashSet<>();
        if (!startHost.isEmpty()) hosts.add(startHost);
        for (String d : declared) {
            if (d == null) continue;
            String h = d.trim().toLowerCase(Locale.ROOT);
            if (h.isEmpty() || isLoopbackHost(h)) continue;
            if (sameSite(h, siteRoot)) hosts.add(h);
        }
        if (generic && !siteRoot.isEmpty()) {
            for (String h : visitedHosts) {
                if (hosts.size() >= MAX_SCOPE_HOSTS) break;
                if (sameSite(h, siteRoot)) hosts.add(h);
            }
        }
        return new ArrayList<>(hosts);
    }

    private View buildToolbar(String title) {
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(8), dp(10), dp(8), dp(10));
        bar.setBackgroundColor(Color.parseColor("#171B24"));

        TextView back = new TextView(this);
        back.setText("‹");
        back.setTextColor(Color.parseColor("#E9EDF5"));
        back.setTextSize(TypedValue.COMPLEX_UNIT_SP, 26);
        back.setPadding(dp(10), 0, dp(10), 0);
        back.setOnClickListener(v -> cancel());
        bar.addView(back);

        TextView tv = new TextView(this);
        tv.setText(title);
        tv.setTextColor(Color.parseColor("#E9EDF5"));
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        tv.setSingleLine(true);
        tv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        bar.addView(tv);

        TextView clear = new TextView(this);
        clear.setText("清Cookie");
        clear.setTextColor(Color.parseColor("#FFB26B"));
        clear.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        clear.setPadding(dp(8), dp(6), dp(8), dp(6));
        clear.setOnClickListener(v -> confirmClear());
        bar.addView(clear);

        autoBtn = new TextView(this);
        autoBtn.setText("自动:开");
        autoBtn.setTextColor(Color.parseColor("#9AA4B8"));
        autoBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        autoBtn.setPadding(dp(8), dp(6), dp(8), dp(6));
        autoBtn.setOnClickListener(v -> {
            autoSave = !autoSave;
            if (!autoSave) {
                cancelAutoFinish();
                stableSince = 0L;
            }
            autoBtn.setText(autoSave ? "自动:开" : "自动:关");
            autoBtn.setTextColor(Color.parseColor(autoSave ? "#7DB0FF" : "#FFB26B"));
            Toast.makeText(this, autoSave
                    ? "认出登录态且 Cookie/令牌更新、稳定后会自动保存"
                    : "已关闭自动保存：登完请点右上角「完成」", Toast.LENGTH_SHORT).show();
        });
        bar.addView(autoBtn);

        TextView done = new TextView(this);
        done.setText("完成");
        done.setTextColor(Color.parseColor("#7DB0FF"));
        done.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        done.setPadding(dp(10), dp(4), dp(6), dp(4));
        done.setOnClickListener(v -> {
            if (!hasAnyCookie() && pageToken.isEmpty()) {
                Toast.makeText(this, "还没读到登录 Cookie 或令牌，先把登录走完", Toast.LENGTH_SHORT).show();
                return;
            }
            if (verifiedCookie()) {
                cancelAutoFinish();
                finishWithResult(false);
                return;
            }
            int n = countPairs(collectCookie());
            new AlertDialog.Builder(this)
                    .setTitle("没完全确认登录态")
                    .setMessage("读到 " + n + " 个 Cookie"
                            + (loginForm ? "，但页面上仍有登录表单/登录按钮" : "，未匹配到明确的会话 Cookie 或退出登录特征")
                            + "。\n\n如果你确定已经登录成功，点「仍然保存」；保存后可在账号池核对余额。旧会话会标记 reused。")
                    .setPositiveButton("仍然保存", (d, w) -> {
                        cancelAutoFinish();
                        manualConfirmed = true;
                        finishWithResult(false);
                    })
                    .setNegativeButton("再看看", null)
                    .show();
        });
        bar.addView(done);

        return bar;
    }

    private void confirmClear() {
        new AlertDialog.Builder(this)
                .setTitle("清掉本站 Cookie 和页面存储？")
                .setMessage("只处理本站点（" + siteRoot + "）范围内的 Cookie 和当前登录页的 localStorage，"
                        + "其他站点不动；会一并清掉浏览器缓存的 token，避免换号后又自动登回旧账号。")
                .setPositiveButton("清掉重登", (d, w) -> doClearAndReopen("已清空本站 Cookie 与页面存储，重新登录…"))
                .setNegativeButton("取消", null)
                .show();
    }

    /** 过期清理：覆盖主机名、带/不带前导点 Domain、父域 siteRoot、根路径与已访问路径前缀。 */
    private void clearScopeCookies() {
        CookieManager cm;
        try {
            cm = CookieManager.getInstance();
        } catch (Exception e) {
            return;
        }
        String expireBase = "=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0";
        for (String host : scopeHosts()) {
            Set<String> names = new LinkedHashSet<>();
            List<String> urls = cookieUrlsForHost(host);
            for (String u : urls) {
                try {
                    String c = cm.getCookie(u);
                    if (c == null) continue;
                    for (String part : c.split(";")) {
                        String p = part.trim();
                        int eq = p.indexOf('=');
                        if (eq > 0) names.add(p.substring(0, eq).trim());
                    }
                } catch (Exception ignored) {
                }
            }
            if (names.isEmpty()) continue;
            Set<String> paths = new LinkedHashSet<>();
            paths.add("/");
            for (String p : pathPrefixes(host)) paths.add(p);
            for (String name : names) {
                for (String path : paths) {
                    String suffix = expireBase + "; Path=" + path;
                    setExpire(cm, host, path, name + suffix);
                    setExpire(cm, host, path, name + suffix + "; Domain=" + host);
                    setExpire(cm, host, path, name + suffix + "; Domain=." + host);
                    if (!siteRoot.isEmpty() && !siteRoot.equals(host)) {
                        setExpire(cm, host, path, name + suffix + "; Domain=" + siteRoot);
                        setExpire(cm, host, path, name + suffix + "; Domain=." + siteRoot);
                    }
                }
            }
        }
        try {
            cm.flush();
        } catch (Exception ignored) {
        }
    }

    private static void setExpire(CookieManager cm, String host, String path, String cookieLine) {
        try {
            String p = path == null || path.isEmpty() || "/".equals(path) ? "" : path;
            cm.setCookie("https://" + host + (p.isEmpty() ? "/" : p), cookieLine);
        } catch (Exception ignored) {
        }
    }

    /** 根据已访问路径生成可能命中的 Cookie Path 前缀（如 /api/v1/chat → /api/v1/chat、/api/v1、/api）。 */
    private List<String> pathPrefixes(String host) {
        Set<String> out = new LinkedHashSet<>();
        Set<String> ps = visitedPaths.get(host);
        if (ps != null) {
            for (String p : ps) {
                String cur = p;
                for (int depth = 0; depth < 4 && cur.length() > 1 && out.size() < 12; depth++) {
                    out.add(cur);
                    int slash = cur.lastIndexOf('/');
                    if (slash <= 0) break;
                    cur = cur.substring(0, slash);
                }
            }
        }
        out.add("/api");
        out.add("/app");
        return new ArrayList<>(out);
    }

    private List<String> cookieUrlsForHost(String host) {
        List<String> urls = new ArrayList<>();
        urls.add("https://" + host + "/");
        for (String p : pathPrefixes(host)) {
            String u = "https://" + host + (p.startsWith("/") ? p : "/" + p);
            if (!urls.contains(u)) urls.add(u);
        }
        return urls;
    }

    private int dp(int v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v,
                getResources().getDisplayMetrics());
    }

    private static int countPairs(String cookie) {
        if (cookie == null || cookie.isEmpty()) return 0;
        int n = 0;
        for (String p : cookie.split(";")) {
            if (p.trim().contains("=")) n += 1;
        }
        return n;
    }

    private Map<String, String> parseCookiePairs(String cookie) {
        Map<String, String> map = new LinkedHashMap<>();
        if (cookie == null || cookie.isEmpty()) return map;
        for (String part : cookie.split(";")) {
            String p = part.trim();
            int eq = p.indexOf('=');
            if (eq <= 0) continue;
            String name = p.substring(0, eq).trim();
            String value = p.substring(eq + 1).trim();
            if (!name.isEmpty() && !map.containsKey(name)) map.put(name, value);
        }
        return map;
    }

    /** 同名 Cookie 按 name 去重（startUrl 主机先读，先出现的赢）；顺带按已访问路径补读非根 Path Cookie。 */
    private String collectCookie() {
        CookieManager cm;
        try {
            cm = CookieManager.getInstance();
        } catch (Exception e) {
            return "";
        }
        Map<String, String> byName = new LinkedHashMap<>();
        for (String host : scopeHosts()) {
            for (String url : cookieUrlsForHost(host)) {
                String c = null;
                try {
                    c = cm.getCookie(url);
                } catch (Exception ignored) {
                }
                if (c == null || c.isEmpty()) continue;
                for (Map.Entry<String, String> e : parseCookiePairs(c).entrySet()) {
                    if (!byName.containsKey(e.getKey())) byName.put(e.getKey(), e.getValue());
                }
            }
        }
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> e : byName.entrySet()) {
            if (sb.length() > 0) sb.append("; ");
            sb.append(e.getKey()).append('=').append(e.getValue());
        }
        return sb.toString();
    }

    private List<String> cookieHosts() {
        List<String> out = new ArrayList<>();
        CookieManager cm;
        try {
            cm = CookieManager.getInstance();
        } catch (Exception e) {
            return out;
        }
        for (String host : scopeHosts()) {
            try {
                String c = cm.getCookie("https://" + host + "/");
                if (c != null && !c.isEmpty()) out.add(host);
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    private static boolean isLoopbackHost(String host) {
        String h = host.toLowerCase(Locale.ROOT);
        return h.equals("127.0.0.1") || h.equals("localhost") || h.equals("::1") || h.equals("[::1]");
    }

    private boolean hasAnyCookie() {
        return !collectCookie().isEmpty();
    }

    /** 过滤统计/埋点 Cookie 后的会话 Cookie 表。 */
    private Map<String, String> sessionPairsOf(String cookie) {
        Map<String, String> src = parseCookiePairs(cookie);
        Map<String, String> out = new TreeMap<>();
        for (Map.Entry<String, String> e : src.entrySet()) {
            if (NOISE_NAME.matcher(e.getKey()).matches()) continue;
            if (e.getValue().isEmpty()) continue;
            out.put(e.getKey(), e.getValue());
        }
        return out;
    }

    private String canonicalSnap(Map<String, String> m) {
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> e : m.entrySet()) {
            sb.append(e.getKey()).append('=').append(e.getValue()).append(';');
        }
        return sb.toString();
    }

    private Map<String, String> lowerKeys(Map<String, String> m) {
        Map<String, String> out = new LinkedHashMap<>();
        for (Map.Entry<String, String> e : m.entrySet()) {
            String k = e.getKey().toLowerCase(Locale.ROOT);
            if (!out.containsKey(k)) out.put(k, e.getValue());
        }
        return out;
    }

    private void captureBaseline() {
        String cookie = collectCookie();
        baselineSession = sessionPairsOf(cookie);
        baselineAllLower = lowerKeys(parseCookiePairs(cookie));
        baselineToken = pageToken == null ? "" : pageToken;
    }

    private String baselineCookieText() {
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> e : baselineSession.entrySet()) {
            if (sb.length() > 0) sb.append("; ");
            sb.append(e.getKey()).append('=').append(e.getValue());
        }
        return sb.toString();
    }

    /** required 按「精确 Cookie 名（忽略大小写）」匹配，值非空且长度 ≥ 4，绝不整串 contains。 */
    private boolean hasRequiredCookies(Map<String, String> lowerMap) {
        if (required.isEmpty() || lowerMap.isEmpty()) return false;
        for (String r : required) {
            if (r == null) return false;
            String v = lowerMap.get(r.trim().toLowerCase(Locale.ROOT));
            if (v == null || v.trim().length() < 4) return false;
        }
        return true;
    }

    private boolean hasRequiredCookies() {
        return hasRequiredCookies(lowerKeys(parseCookiePairs(collectCookie())));
    }

    /** required Cookie 中至少一个相对开页基线新增或值发生变化。 */
    private boolean requiredFresh(Map<String, String> lowerMap) {
        for (String r : required) {
            if (r == null) continue;
            String key = r.trim().toLowerCase(Locale.ROOT);
            String now = lowerMap.get(key);
            if (now != null && now.length() >= 4 && !Objects.equals(baselineAllLower.get(key), now)) {
                return true;
            }
        }
        return false;
    }

    private boolean hasAuthLikeCookie() {
        Map<String, String> m = parseCookiePairs(collectCookie());
        for (Map.Entry<String, String> e : m.entrySet()) {
            String name = e.getKey();
            String value = e.getValue();
            if (value.length() < 8) continue;
            if (NOISE_NAME.matcher(name).matches() || NON_AUTH_NAME.matcher(name).matches()) continue;
            if (AUTH_NAME.matcher(name).matches()) return true;
        }
        return false;
    }

    /** fresh：会话 Cookie（非统计）有新增或值变化，或拿到了开页时没有的令牌；统计 Cookie 变化不算。 */
    private boolean isSessionFresh(Map<String, String> curSession) {
        for (Map.Entry<String, String> e : curSession.entrySet()) {
            String old = baselineSession.get(e.getKey());
            if (old == null || !old.equals(e.getValue())) return true;
        }
        return false;
    }

    private boolean isTokenFresh() {
        return pageToken != null && !pageToken.isEmpty() && !pageToken.equals(baselineToken);
    }

    private static boolean isPlausibleTokenValue(String v) {
        if (v == null) return false;
        String s = v.trim();
        if (s.length() < 16 || s.length() > 4096) return false;
        if (s.matches("[0-9]+")) return false;
        if (s.matches("(?i)^https?:.*")) return false;
        if (s.startsWith("{") || s.startsWith("[")) return false;
        return true;
    }

    private String buildProbeJs() {
        JSONArray arr = new JSONArray();
        List<String> list = tokenKeys.isEmpty()
                ? Arrays.asList("access_token", "accessToken", "_token", "token", "id_token", "jwt")
                : tokenKeys;
        for (String k : list) {
            if (k != null && !k.trim().isEmpty()) arr.put(k.trim());
        }
        return PROBE_JS_TEMPLATE.replace("__TOKEN_KEYS__", arr.toString());
    }

    /** 让页面自证一次「登没登上」（异步，结果回来再刷新状态栏）。 */
    private void probePage() {
        if (webView == null || finished) return;
        lastProbeAt = System.currentTimeMillis();
        try {
            webView.evaluateJavascript(buildProbeJs(), value -> {
                if (value == null || finished) return;
                try {
                    String json = value.trim();
                    if (json.startsWith("\"")) {
                        json = new JSONArray("[" + json + "]").getString(0);
                    }
                    if (json.isEmpty()) return;
                    JSONObject o = new JSONObject(json);
                    boolean f = o.optBoolean("f", false) || o.optBoolean("p", false);
                    loginForm = f;
                    passwordForm = o.optBoolean("p", false) || f;
                    pageLoggedIn = !loginForm && o.optBoolean("l", false);
                    if (loginForm) cancelAutoFinish();
                    String t = o.optString("t", "");
                    String newToken = "";
                    if (t != null && !t.isEmpty()) {
                        int sep = t.indexOf(SEP_CHAR);
                        if (sep > 0) {
                            String k = t.substring(0, sep);
                            String v = t.substring(sep + 1);
                            if (isPlausibleTokenValue(v)) newToken = k + SEP + v;
                        }
                    }
                    if (!newToken.isEmpty()) {
                        pageToken = newToken;
                    } else {
                        // 当前页面属于本站可注册域但没探到令牌：清掉旧令牌，不跨 origin 残留旧值
                        String curHost = hostOf(webView.getUrl());
                        if (sameSite(curHost, siteRoot) || loginForm) pageToken = "";
                    }
                } catch (Exception ignored) {
                }
            });
        } catch (Exception ignored) {
        }
    }

    /** 实时判定当前是否满足自动保存（每次用最新 Cookie 和页面状态重算，400ms 延迟执行前也会再跑一遍）。 */
    private boolean isAutoEligibleNow() {
        if (!autoSave || finished || !pageFinished || loginForm) return false;
        String cookie = collectCookie();
        Map<String, String> lowerMap = lowerKeys(parseCookiePairs(cookie));
        Map<String, String> curSession = sessionPairsOf(cookie);
        boolean exact = hasRequiredCookies(lowerMap);
        boolean pageStrong = pageLoggedIn && !loginForm;
        // 纯 authLike（匿名 JSESSIONID/普通 session 名）不自动保存，留给手动「完成」确认
        if (!exact && !pageStrong) return false;
        if (cookie.isEmpty() && pageToken.isEmpty()) return false;
        if (exact && loginForm && !requiredFresh(lowerMap)) return false;
        boolean fresh = isSessionFresh(curSession) || isTokenFresh();
        boolean okReuse = reusedExisting && (exact || pageStrong);
        return fresh || okReuse;
    }

    private void cancelAutoFinish() {
        finishScheduled = false;
        handler.removeCallbacks(autoFinishRunnable);
    }

    private void refresh() {
        if (finished || status == null) return;
        String cookie = collectCookie();
        int count = countPairs(cookie);
        long now = System.currentTimeMillis();

        if (now - lastProbeAt > 2400L) probePage();

        Map<String, String> lowerMap = lowerKeys(parseCookiePairs(cookie));
        Map<String, String> curSession = sessionPairsOf(cookie);
        String sessionSnap = canonicalSnap(curSession);
        boolean exact = hasRequiredCookies(lowerMap);
        boolean pageStrong = pageLoggedIn && !loginForm;
        boolean fresh = isSessionFresh(curSession) || isTokenFresh();
        boolean strongReady = pageFinished && !loginForm && (exact || pageStrong)
                && (fresh || reusedExisting) && (count > 0 || !pageToken.isEmpty());
        boolean autoEligible = autoSave && isAutoEligibleNow();
        boolean verifiedNow = (exact && (!loginForm || requiredFresh(lowerMap))) || pageStrong;
        boolean weak = hasAnyCookie() && !verifiedNow;
        long needMs = exact ? STABLE_EXACT_MS : STABLE_GENERIC_MS;

        if (autoEligible && pageFinished) {
            if (stableSince == 0L || !sessionSnap.equals(stableSessionSnap)) {
                stableSince = now;
                stableSessionSnap = sessionSnap;
            }
        } else {
            stableSince = 0L;
            stableSessionSnap = "";
        }
        long stableFor = stableSince == 0L ? 0L : now - stableSince;

        List<String> hosts = cookieHosts();
        String hostText = hosts.isEmpty()
                ? (pageToken.isEmpty() ? "将存: （还没读到）" : "已抓到 localStorage 令牌")
                : "将存 " + hosts.size() + " 个域: " + String.join(", ", hosts.size() > 3
                        ? hosts.subList(0, 3) : hosts) + (hosts.size() > 3 ? " …" : "");

        if (count == 0 && pageToken.isEmpty()) {
            status.setText("等待登录…（登完自动保存；" + hostText + "）");
        } else if (loginForm) {
            status.setText("当前还是登录页（" + count + " 个 Cookie），请先完成验证码/密码/扫码登录；不会按时间自动退出 · " + hostText);
        } else if (autoEligible && !pageFinished) {
            status.setText("已读到 " + count + " 个 Cookie，页面还在加载，先不保存…");
        } else if (reusedExisting && !fresh && !verifiedNow) {
            status.setText("⚠️ 这是进页面之前就有的旧会话。要换账号请点「清Cookie」；确认是它本人可点右上角「完成」 · " + hostText);
        } else if (strongReady) {
            String tag = exact ? "" : "（按页面登录后特征判定）";
            if (!autoSave) {
                status.setText("已读到 " + count + " 个 Cookie" + tag + " · 自动保存已关，请点「完成」 · " + hostText);
            } else if (stableFor < needMs) {
                long remain = (needMs - stableFor) / 1000 + 1;
                status.setText("已读到 " + count + " 个 Cookie" + tag + "，确认登录态稳定中（约 " + remain + " 秒）… · " + hostText);
            } else {
                status.setText("已读到 " + count + " 个 Cookie" + tag + "，正在保存… · " + hostText);
            }
        } else if (weak && !loginForm && (hasAuthLikeCookie() || pageLoggedIn)) {
            status.setText("已读到 " + count + " 个疑似会话 Cookie（相对开页未变化或需人工确认）。若已登录成功请点右上角「完成」 · " + hostText);
        } else {
            status.setText("已读到 " + count + " 个 Cookie，还没看到明确的登录后状态，继续把登录走完 · " + hostText);
        }

        if (autoEligible && stableFor >= needMs && !finishScheduled) {
            finishScheduled = true;
            handler.postDelayed(autoFinishRunnable, 400);
        } else if (!autoEligible && finishScheduled) {
            cancelAutoFinish();
        }
    }

    private boolean verifiedCookie() {
        String cookie = collectCookie();
        if (cookie.isEmpty() && pageToken.isEmpty()) return false;
        Map<String, String> lowerMap = lowerKeys(parseCookiePairs(cookie));
        boolean exactOk = hasRequiredCookies(lowerMap) && (!loginForm || requiredFresh(lowerMap));
        return exactOk || (pageLoggedIn && !loginForm && (countPairs(cookie) > 0 || !pageToken.isEmpty()));
    }

    private void finishWithResult(boolean fromAuto) {
        if (finished) return;
        if (fromAuto && !isAutoEligibleNow()) return;
        finished = true;
        cancelAutoFinish();
        handler.removeCallbacks(pollTask);
        try {
            String cookie = collectCookie();
            boolean verified = verifiedCookie();
            boolean weak = !verified && (!cookie.isEmpty() || !pageToken.isEmpty());
            JSONObject o = new JSONObject();
            o.put("ok", !cookie.isEmpty() || !pageToken.isEmpty());
            o.put("verified", verified);
            o.put("weak", weak);
            o.put("manualConfirmed", manualConfirmed);
            o.put("token", pageToken == null ? "" : pageToken);
            o.put("reused", reusedExisting && !(isSessionFresh(sessionPairsOf(cookie)) || isTokenFresh()));
            o.put("fresh", isSessionFresh(sessionPairsOf(cookie)) || isTokenFresh());
            o.put("provider", provider);
            o.put("cookie", cookie);
            JSONArray arr = new JSONArray();
            for (String h : cookieHosts()) arr.put(h);
            o.put("domains", arr);
            o.put("url", webView != null ? String.valueOf(webView.getUrl()) : "");
            Intent data = new Intent();
            data.putExtra("payload", o.toString());
            setResult(RESULT_OK, data);
        } catch (Exception e) {
            setResult(RESULT_CANCELED);
        }
        finish();
    }

    private void cancel() {
        if (finished) return;
        finished = true;
        cancelAutoFinish();
        handler.removeCallbacks(pollTask);
        setResult(RESULT_CANCELED);
        finish();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        cancel();
    }

    @Override
    protected void onDestroy() {
        cancelAutoFinish();
        handler.removeCallbacks(pollTask);
        if (webView != null) {
            try {
                webView.stopLoading();
                webView.setWebViewClient(null);
                webView.destroy();
            } catch (Exception ignored) {
            }
            webView = null;
        }
        super.onDestroy();
    }
}
