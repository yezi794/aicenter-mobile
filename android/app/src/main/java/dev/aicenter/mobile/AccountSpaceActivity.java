package dev.aicenter.mobile;

import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import androidx.webkit.WebViewCompat;
import java.net.URI;

/** Independent website only. No access to credentials or browser storage via app code. */
public final class AccountSpaceActivity extends Activity {
    private WebView web;
    private String host;
    private boolean stopping;

    private boolean allowed(String url) {
        try {
            URI uri = URI.create(url);
            return "https".equalsIgnoreCase(uri.getScheme()) && host.equalsIgnoreCase(uri.getHost())
                    && uri.getRawUserInfo() == null && (uri.getPort() == -1 || uri.getPort() == 443);
        } catch (RuntimeException e) { return false; }
    }

    private void leave(String message) {
        if (stopping) return;
        stopping = true;
        if (web != null) web.stopLoading();
        Toast.makeText(this, message, Toast.LENGTH_LONG).show();
        finish();
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        try {
            if (!AccountSpaces.available()) { leave("此设备不支持独立网页，请使用官方入口"); return; }
            String pid = getIntent().getStringExtra("provider");
            String name = AccountSpaces.profile(pid, getIntent().getStringExtra("id"));
            String url = SpaceSites.url(pid);
            host = Uri.parse(url).getHost();
            if (!allowed(url)) { leave("入口地址有误"); return; }
            LinearLayout root = new LinearLayout(this);
            root.setOrientation(LinearLayout.VERTICAL);
            root.setBackgroundColor(Color.rgb(19, 43, 49));
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                v.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
                return insets.consumeSystemWindowInsets();
            });
            LinearLayout bar = new LinearLayout(this);
            bar.setGravity(android.view.Gravity.CENTER_VERTICAL);
            Button close = new Button(this);
            close.setText("关闭");
            close.setOnClickListener(v -> finish());
            TextView label = new TextView(this);
            label.setTextColor(Color.WHITE);
            label.setText("独立网页  ·  " + name.substring(name.length()-6) + "\n" + host);
            bar.addView(close);
            bar.addView(label, new LinearLayout.LayoutParams(0, -2, 1));
            root.addView(bar);
            web = new WebView(this);
            WebViewCompat.setProfile(web, name);
            web.setSaveEnabled(false);
            WebSettings s = web.getSettings();
            s.setAllowFileAccess(false);
            s.setAllowContentAccess(false);
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
            s.setJavaScriptCanOpenWindowsAutomatically(false);
            s.setSupportMultipleWindows(false);
            s.setGeolocationEnabled(false);
            s.setDomStorageEnabled(true);
            s.setJavaScriptEnabled(true);
            web.setWebViewClient(new WebViewClient() {
                @Override public WebResourceResponse shouldInterceptRequest(WebView w, WebResourceRequest r) {
                    if (r.isForMainFrame() && !allowed(r.getUrl().toString())) {
                        w.post(() -> {
                            if (!isFinishing() && !isDestroyed()) leave("跨站请求已中止，请使用系统浏览器。");
                        });
                        return new WebResourceResponse("text/plain", "UTF-8", null);
                    }
                    return null;
                }
                private boolean block(String target) {
                    if (allowed(target)) return false;
                    leave("跨站跳转已停止，请从官方入口在系统浏览器重新开始。");
                    return true;
                }
                @Override public boolean shouldOverrideUrlLoading(WebView w, WebResourceRequest r) {
                    return r.isForMainFrame() && block(r.getUrl().toString());
                }
                @Override public boolean shouldOverrideUrlLoading(WebView w, String target) {
                    return block(target);
                }
                @Override public void onPageStarted(WebView w, String target, android.graphics.Bitmap icon) {
                    block(target);
                }
            });
            root.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
            setContentView(root);
            web.loadUrl(url);
        } catch (RuntimeException e) { leave("独立网页不可用，请使用官方入口"); }
    }

    @Override public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else finish();
    }

    @Override protected void onDestroy() {
        if (web != null) {
            if (web.getParent() instanceof ViewGroup) ((ViewGroup)web.getParent()).removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
