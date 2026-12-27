package dev.aicenter.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

/**
 * 开机 / 改时间 / 改时区 / 应用升级后补排程（P4）。
 * 系统会清掉闹钟，这里一次性把明天那个重新挂上。
 */
public class BootReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (action == null) return;
        boolean relevant = Intent.ACTION_BOOT_COMPLETED.equals(action)
                || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)
                || Intent.ACTION_TIME_CHANGED.equals(action)
                || Intent.ACTION_TIMEZONE_CHANGED.equals(action)
                || "android.intent.action.QUICKBOOT_POWERON".equals(action);
        if (!relevant) return;

        // 每日签到提醒：开机/升级/改时间后补排程（独立于保活）
        try {
            SharedPreferences remind = context.getSharedPreferences(ReminderPlugin.PREFS, Context.MODE_PRIVATE);
            if (remind.getBoolean("enabled", false)) {
                ReminderPlugin.schedule(context, remind.getInt("hour", 8), remind.getInt("minute", 30));
            }
        } catch (RuntimeException ignored) {
        }

        SharedPreferences prefs = context.getSharedPreferences(KeepAlivePlugin.PREFS, Context.MODE_PRIVATE);
        if (!prefs.getBoolean("enabled", false)) return;
        int hour = prefs.getInt("hour", 8);
        int minute = prefs.getInt("minute", 30);
        KeepAliveScheduler.schedule(context, hour, minute);
        if (prefs.getBoolean("guard", false)) {
            try {
                KeepAliveService.start(context);
            } catch (RuntimeException ignored) {
                // Android 12+ 从后台起前台服务可能被拒；闹钟照样有效
            }
        }
    }
}
