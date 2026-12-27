package dev.aicenter.mobile;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.PowerManager;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * 保活桥（P4）：只做三件事 —— 排每日闹钟、开关前台守护、引导用户手动关电池优化。
 *
 * 刻意不做：任何厂商白名单强弹、后台偷偷跑 WebView 签到、伪造「已签到」。
 */
@CapacitorPlugin(name = "KeepAlive")
public class KeepAlivePlugin extends Plugin {

    static final String PREFS = "aicenter_keepalive";

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private JSObject statusObject() {
        SharedPreferences p = prefs();
        boolean enabled = p.getBoolean("enabled", false);
        int hour = p.getInt("hour", 8);
        int minute = p.getInt("minute", 30);
        boolean guard = p.getBoolean("guard", false);

        JSObject out = new JSObject();
        out.put("enabled", enabled);
        out.put("hour", hour);
        out.put("minute", minute);
        out.put("guard", guard);
        out.put("lastAlarmAt", p.getLong("lastAlarmAt", 0L));
        out.put("lastRunAt", p.getLong("lastRunAt", 0L));
        out.put("nextAt", enabled ? KeepAliveScheduler.nextAt(hour, minute) : 0L);
        out.put("batteryIgnored", isBatteryIgnored());
        out.put("exactAllowed", exactAllowed());
        return out;
    }

    private boolean isBatteryIgnored() {
        PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
    }

    private boolean exactAllowed() {
        if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.S) return true;
        android.app.AlarmManager am =
                (android.app.AlarmManager) getContext().getSystemService(Context.ALARM_SERVICE);
        return am != null && am.canScheduleExactAlarms();
    }

    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(statusObject());
    }

    @PluginMethod
    public void configure(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled", false);
        Integer hour = call.getInt("hour", 8);
        Integer minute = call.getInt("minute", 30);
        Boolean guard = call.getBoolean("guard", false);

        boolean on = enabled != null && enabled;
        int h = hour == null ? 8 : Math.max(0, Math.min(23, hour));
        int m = minute == null ? 30 : Math.max(0, Math.min(59, minute));
        boolean keepGuard = guard != null && guard;

        prefs().edit()
                .putBoolean("enabled", on)
                .putInt("hour", h)
                .putInt("minute", m)
                .putBoolean("guard", keepGuard)
                .apply();

        if (on) {
            KeepAliveScheduler.schedule(getContext(), h, m);
        } else {
            KeepAliveScheduler.cancel(getContext());
        }
        if (keepGuard && on) {
            KeepAliveService.start(getContext());
        } else {
            KeepAliveService.stop(getContext());
        }
        if (on) askNotificationPermission();
        call.resolve(statusObject());
    }

    /** Android 13+ 要通知权限，否则到点那条提醒会被系统悄悄丢掉。 */
    private void askNotificationPermission() {
        if (android.os.Build.VERSION.SDK_INT < 33) return;
        try {
            if (getContext().checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                    == android.content.pm.PackageManager.PERMISSION_GRANTED) return;
            getActivity().requestPermissions(
                    new String[]{"android.permission.POST_NOTIFICATIONS"}, 4201);
        } catch (RuntimeException ignored) {
            // 用户拒绝过就只有前台守护那条通知，不影响闹钟本身
        }
    }

    /** 页面跑完一次补签后回报，界面显示「上次自动签到」。 */
    @PluginMethod
    public void reportRun(PluginCall call) {
        prefs().edit().putLong("lastRunAt", System.currentTimeMillis()).apply();
        call.resolve(statusObject());
    }

    /** 打开系统的电池优化设置（手动引导，不申请豁免、不弹窗骚扰）。 */
    @PluginMethod
    public void openBatterySettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve(statusObject());
        } catch (RuntimeException error) {
            try {
                Intent fallback = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                fallback.setData(Uri.parse("package:" + getContext().getPackageName()));
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(fallback);
                call.resolve(statusObject());
            } catch (RuntimeException second) {
                call.reject("这台机器打不开电池设置，去「设置 → 应用 → AI 聚合中心 → 耗电管理」手动允许后台运行", second);
            }
        }
    }
}
