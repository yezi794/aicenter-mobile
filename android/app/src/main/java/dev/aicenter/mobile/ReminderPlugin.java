package dev.aicenter.mobile;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.Calendar;

/**
 * 每日签到提醒：AlarmManager 每天定点发一条系统通知，点开进 App 签到。
 * 和 KeepAlive（自动补签）互不影响：App 进程活着也照样提醒。
 */
@CapacitorPlugin(name = "Reminder")
public class ReminderPlugin extends Plugin {

    static final String PREFS = "aicenter_reminder";
    static final String ACTION_REMIND = "dev.aicenter.mobile.REMIND";

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static PendingIntent pending(Context context) {
        Intent intent = new Intent(context, ReminderReceiver.class);
        intent.setAction(ACTION_REMIND);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(context, 2001, intent, flags);
    }

    static long nextAt(int hour, int minute) {
        Calendar cal = Calendar.getInstance();
        cal.set(Calendar.HOUR_OF_DAY, hour);
        cal.set(Calendar.MINUTE, minute);
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);
        if (cal.getTimeInMillis() <= System.currentTimeMillis()) cal.add(Calendar.DAY_OF_YEAR, 1);
        return cal.getTimeInMillis();
    }

    static void schedule(Context context, int hour, int minute) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        PendingIntent pi = pending(context);
        long at = nextAt(hour, minute);
        boolean exact = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) exact = am.canScheduleExactAlarms();
        try {
            if (exact) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        } catch (SecurityException e) {
            try { am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi); } catch (RuntimeException ignored) { }
        }
    }

    static void cancel(Context context) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        try { am.cancel(pending(context)); } catch (RuntimeException ignored) { }
    }

    private boolean canNotify() {
        if (Build.VERSION.SDK_INT >= 33) {
            try {
                return getContext().checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                        == android.content.pm.PackageManager.PERMISSION_GRANTED;
            } catch (RuntimeException e) {
                return false;
            }
        }
        return true;
    }

    private JSObject statusObject() {
        SharedPreferences p = prefs();
        boolean enabled = p.getBoolean("enabled", false);
        int hour = p.getInt("hour", 8);
        int minute = p.getInt("minute", 30);
        JSObject out = new JSObject();
        out.put("enabled", enabled);
        out.put("hour", hour);
        out.put("minute", minute);
        out.put("nextAt", enabled ? nextAt(hour, minute) : 0L);
        out.put("notified", canNotify());
        out.put("permission", canNotify());
        return out;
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
        boolean on = enabled != null && enabled;
        int h = hour == null ? 8 : Math.max(0, Math.min(23, hour));
        int m = minute == null ? 30 : Math.max(0, Math.min(59, minute));
        prefs().edit().putBoolean("enabled", on).putInt("hour", h).putInt("minute", m).apply();
        if (on) {
            ReminderReceiver.ensureChannel(getContext());
            schedule(getContext(), h, m);
            askNotification();
        } else {
            cancel(getContext());
        }
        call.resolve(statusObject());
    }

    @PluginMethod
    public void test(PluginCall call) {
        ReminderReceiver.ensureChannel(getContext());
        ReminderReceiver.postNotice(getContext(), prefs().getInt("hour", 8), prefs().getInt("minute", 30), true);
        JSObject ret = new JSObject();
        ret.put("ok", canNotify());
        call.resolve(ret);
    }

    private void askNotification() {
        if (Build.VERSION.SDK_INT < 33 || canNotify()) return;
        try {
            getActivity().requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 4301);
        } catch (RuntimeException ignored) {
            // 用户拒绝过也不影响闹钟本身，只是通知不显示
        }
    }
}
