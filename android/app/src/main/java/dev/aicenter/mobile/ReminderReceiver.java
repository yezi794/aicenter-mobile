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

import androidx.core.app.NotificationCompat;

/** 每日签到提醒的落点：发通知 + 排明天。 */
public class ReminderReceiver extends BroadcastReceiver {

    static final String CHANNEL_ID = "aicenter_reminder";
    static final int NOTICE_ID = 4201;

    static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "每日签到提醒", NotificationManager.IMPORTANCE_DEFAULT);
        channel.setDescription("每天到点提醒你去签到");
        nm.createNotificationChannel(channel);
    }

    static void postNotice(Context context, int hour, int minute, boolean test) {
        try {
            ensureChannel(context);
            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            Intent open = new Intent(context, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = PendingIntent.getActivity(context, 2002, open, flags);
            String time = String.format(java.util.Locale.ROOT, "%02d:%02d", hour, minute);
            Notification n = new NotificationCompat.Builder(context, CHANNEL_ID)
                    .setSmallIcon(android.R.drawable.stat_notify_sync)
                    .setContentTitle(test ? "测试：该签到啦（" + time + "）" : "该签到啦（" + time + "）")
                    .setContentText("点一下打开 AI 聚合中心，把今天的签到领了")
                    .setAutoCancel(true)
                    .setContentIntent(pi)
                    .build();
            nm.notify(NOTICE_ID, n);
        } catch (RuntimeException ignored) {
            // 通知发不出去（权限被拒等）不崩
        }
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null) return;
        try {
            SharedPreferences prefs = context.getSharedPreferences(ReminderPlugin.PREFS, Context.MODE_PRIVATE);
            boolean enabled = prefs.getBoolean("enabled", false);
            int hour = prefs.getInt("hour", 8);
            int minute = prefs.getInt("minute", 30);
            if (!enabled) return;
            ReminderPlugin.schedule(context, hour, minute);
            postNotice(context, hour, minute, false);
        } catch (RuntimeException ignored) {
            // 广播里任何异常都不能抛出去
        }
    }
}
