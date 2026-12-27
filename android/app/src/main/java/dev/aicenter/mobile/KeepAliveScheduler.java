package dev.aicenter.mobile;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import java.util.Calendar;

/**
 * 每天定点唤醒（P4 保活，裁剪版）。
 *
 * 口径（照 keepalive「裁剪后用」）：
 * - 优先 `setExactAndAllowWhileIdle`（有精确闹钟权限时），否则降级
 *   `setAndAllowWhileIdle` + `setWindow`，不申请敏感权限、不跟系统对抗；
 * - 开机 / 改时间 / 改时区 / 应用升级后一律补排程（BootReceiver）；
 * - 不用任何厂商专用保活（HwKeepAliveWorker 之类），电池白名单只做手动引导。
 */
final class KeepAliveScheduler {

    static final String ACTION_TICK = "dev.aicenter.mobile.TICK";

    private KeepAliveScheduler() {
    }

    static PendingIntent pending(Context context) {
        Intent intent = new Intent(context, KeepAliveReceiver.class);
        intent.setAction(ACTION_TICK);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(context, 1001, intent, flags);
    }

    /** 下一次触发时间戳：今天 HH:mm 还没到就是今天，否则明天。 */
    static long nextAt(int hour, int minute) {
        Calendar cal = Calendar.getInstance();
        cal.set(Calendar.HOUR_OF_DAY, hour);
        cal.set(Calendar.MINUTE, minute);
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);
        if (cal.getTimeInMillis() <= System.currentTimeMillis()) {
            cal.add(Calendar.DAY_OF_YEAR, 1);
        }
        return cal.getTimeInMillis();
    }

    static void schedule(Context context, int hour, int minute) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        PendingIntent pi = pending(context);
        long at = nextAt(hour, minute);
        boolean exact = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            exact = am.canScheduleExactAlarms();
        }
        try {
            if (exact) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            } else {
                // 没精确闹钟权限：退化成「允许休眠时触发」，误差几分钟，够用且不需要授权
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            }
        } catch (SecurityException ignored) {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        }
    }

    static void cancel(Context context) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        am.cancel(pending(context));
    }
}
