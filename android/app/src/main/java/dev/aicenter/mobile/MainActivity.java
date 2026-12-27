package dev.aicenter.mobile;

import android.os.Bundle;
import android.webkit.WebView;

import java.lang.ref.WeakReference;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeActivity;

import dev.aicenter.mobile.controls.MobileControls;

public class MainActivity extends BridgeActivity {

    /** 闹钟到点时要知道当前有没有活着的页面（没有就只能发通知）。 */
    private static WeakReference<MainActivity> CURRENT = new WeakReference<>(null);

    public static MainActivity current() {
        return CURRENT.get();
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 必须在 super.onCreate 之前注册内置插件。
        registerPlugin(AccountSpaces.class);
        registerPlugin(VaultPlugin.class);
        registerPlugin(LoginCapturePlugin.class);
        registerPlugin(AiGatewayPlugin.class);
        registerPlugin(KeepAlivePlugin.class);
        registerPlugin(ReminderPlugin.class);
        registerPlugin(DiagnosticsPlugin.class);
        registerPlugin(OfmHttpPlugin.class);
        registerPlugin(BackupFilePlugin.class);
        registerPlugin(RelayTunnelPlugin.class);
        // 屏幕隐私（FLAG_SECURE）+ 独立客户端授权（列表/撤销可用，签发待网关接入）
        registerPlugin(MobileControls.class);
        // 闪退日志：只写到 App 私有目录，方便用户在「我的 → 诊断」里反馈
        try { CrashLog.install(getApplicationContext()); } catch (Throwable ignored) { }
        super.onCreate(savedInstanceState);
        CURRENT = new WeakReference<>(this);

        // 3.4.1 更新：用户要求关掉截屏限制，不再设置 FLAG_SECURE。

        // 物理返回键：先问 H5（页面内回退 / router.back），
        // H5 说没得退（'0'）时退到桌面而不是杀进程。
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView wv = getBridge() != null ? getBridge().getWebView() : null;
                if (wv == null) {
                    moveTaskToBack(true);
                    return;
                }
                wv.evaluateJavascript(
                        "(function(){try{return (window.__aicenterBack&&window.__aicenterBack())||'0'}catch(e){return '0'}})()",
                        value -> {
                            boolean handled = value != null && value.contains("1");
                            if (!handled) {
                                // 根页面：退到后台，保留现场，不 finish()
                                moveTaskToBack(true);
                            }
                        });
            }
        });
    }
}
