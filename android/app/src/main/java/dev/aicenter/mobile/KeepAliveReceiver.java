package dev.aicenter.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.webkit.WebView;

import androidx.core.app.NotificationCompat;

/**
 * 每日闹钟的接收方（P4）。
 *
 * 两种落点：
 * 1. **进程还活着**（App 在后台没被系统清）：直接把唤醒交给页面里的补签逻辑，
 *    跑完再排明天的闹钟；
 * 2. **进程没了**：发一条通知，点开就进 App，进 App 时看门狗会补签 ——
 *    不在后台偷偷跑 WebView，也不骗用户说「已自动签到」。
 */
public class KeepAliveReceiver extends BroadcastReceiver {

    static final String CHANNEL_ID = "aicenter_keepalive";
    static final int NOTICE_ID = 4101;

    @Override
    public void onReceive(Context context, Intent intent) {
        SharedPreferences prefs = context.getSharedPreferences(AiGatewayPlugin.PREFS, Context.MODE_PRIVATE);
        SharedPreferences keep = context.getSharedPreferences(KeepAlivePlugin.PREFS, Context.MODE_PRIVATE);
        boolean enabled = keep.getBoolean("enabled", false);
        int hour = keep.getInt("hour", 8);
        int minute = keep.getInt("minute", 30);

        // 先把明天的排上，避免这次失败后再也不响
        if (enabled) KeepAliveScheduler.schedule(context, hour, minute);
        prefs.edit().putLong("lastAlarmAt", System.currentTimeMillis()).apply();

        MainActivity alive = MainActivity.current();
        WebView webView = alive != null && alive.getBridge() != null ? alive.getBridge().getWebView() : null;
        if (webView != null) {
            webView.post(() -> webView.evaluateJavascript(
                    "(function(){try{window.__aicenterScheduledTick&&window.__aicenterScheduledTick('alarm');return '1'}catch(e){return '0'}})()",
                    null));
            return;
        }
        notifyUser(context, hour, minute);
    }

    private void notifyUser(Context context, int hour, int minute) {
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "每日签到提醒", NotificationManager.IMPORTANCE_DEFAULT);
            channel.setDescription("到点提醒你打开应用补签到");
            nm.createNotificationChannel(channel);
        }
        Intent open = new Intent(context, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(context, 1002, open, flags);

        String time = String.format(java.util.Locale.ROOT, "%02d:%02d", hour, minute);
        Notification n = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle("该签到了（" + time + "）")
                .setContentText("点一下打开 AI 聚合中心，会自动把今天该签的补上")
                .setAutoCancel(true)
                .setContentIntent(pi)
                .build();
        nm.notify(NOTICE_ID, n);
    }
}
