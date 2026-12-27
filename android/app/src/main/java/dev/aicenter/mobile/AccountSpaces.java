package dev.aicenter.mobile;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import androidx.webkit.ProfileStore;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Only profile identifiers cross the bridge. Sites never receive a bridge. */
@CapacitorPlugin(name = "AccountSpaces")
public final class AccountSpaces extends Plugin {
    static boolean available() {
        try { return WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE); }
        catch (RuntimeException e) { return false; }
    }

    static String profile(String provider, String id) {
        if (SpaceSites.url(provider) == null || id == null || !id.matches("plug-[a-f0-9]{32}")) {
            throw new IllegalArgumentException();
        }
        return "ac35_" + provider + "_" + id.substring(5);
    }

    @PluginMethod public void capabilities(PluginCall call) {
        new Handler(Looper.getMainLooper()).post(() -> {
            JSObject result = new JSObject();
            result.put("available", available());
            call.resolve(result);
        });
    }

    @PluginMethod public void open(PluginCall call) { run(call, false); }
    @PluginMethod public void clear(PluginCall call) { run(call, true); }

    private void run(PluginCall call, boolean clear) {
        new Handler(Looper.getMainLooper()).post(() -> {
            try {
                String pid = call.getString("provider");
                String id = call.getString("id");
                String name = profile(pid, id);
                SharedPreferences marks = getContext().getSharedPreferences("ac35_spaces", Context.MODE_PRIVATE);
                if (clear) {
                    if (available()) ProfileStore.getInstance().deleteProfile(name);
                    else if (marks.getBoolean(name, false)) { call.reject("profile_unavailable"); return; }
                    if (!marks.edit().remove(name).commit()) { call.reject("store_failed"); return; }
                } else {
                    if (!available() || getActivity() == null || getActivity().isFinishing()) {
                        call.reject("profile_unavailable"); return;
                    }
                    if (!marks.edit().putBoolean(name, true).commit()) { call.reject("store_failed"); return; }
                    getActivity().startActivity(new Intent(getActivity(), AccountSpaceActivity.class)
                        .putExtra("provider", pid).putExtra("id", id));
                }
                call.resolve();
            } catch (RuntimeException e) { call.reject("profile_busy_or_invalid"); }
        });
    }
}
