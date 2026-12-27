package dev.aicenter.mobile;

import android.content.Intent;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;

/** H5 → 应用内登录采集页的桥。 */
@CapacitorPlugin(name = "LoginCapture")
public class LoginCapturePlugin extends Plugin {

    @PluginMethod
    public void open(PluginCall call) {
        Intent intent = new Intent(getContext(), LoginCaptureActivity.class);
        intent.putExtra(LoginCaptureActivity.EXTRA_PROVIDER, call.getString("provider", ""));
        intent.putExtra(LoginCaptureActivity.EXTRA_TITLE, call.getString("title", "登录"));
        intent.putExtra(LoginCaptureActivity.EXTRA_START_URL, call.getString("startUrl", ""));
        intent.putStringArrayListExtra(LoginCaptureActivity.EXTRA_DOMAINS,
                toList(call.getArray("domains")));
        intent.putStringArrayListExtra(LoginCaptureActivity.EXTRA_REQUIRED,
                toList(call.getArray("required")));
        intent.putExtra(LoginCaptureActivity.EXTRA_GENERIC, call.getBoolean("generic", false));
        intent.putExtra(LoginCaptureActivity.EXTRA_CLEAR_BEFORE, call.getBoolean("clearBefore", false));
        intent.putStringArrayListExtra(LoginCaptureActivity.EXTRA_TOKEN_KEYS,
                toList(call.getArray("tokenKeys")));
        startActivityForResult(call, intent, "onCaptureResult");
    }

    private ArrayList<String> toList(JSArray arr) {
        ArrayList<String> out = new ArrayList<>();
        if (arr == null) return out;
        for (int i = 0; i < arr.length(); i++) {
            try {
                out.add(arr.getString(i));
            } catch (Exception ignored) {
                // 非字符串项直接跳过
            }
        }
        return out;
    }

    @ActivityCallback
    private void onCaptureResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != android.app.Activity.RESULT_OK || data == null) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("canceled", true);
            call.resolve(ret);
            return;
        }
        String payload = data.getStringExtra("payload");
        try {
            JSONObject o = new JSONObject(payload == null ? "{}" : payload);
            JSObject ret = new JSObject();
            ret.put("ok", o.optBoolean("ok", false));
            ret.put("verified", o.optBoolean("verified", false));
            ret.put("weak", o.optBoolean("weak", false));
            ret.put("manualConfirmed", o.optBoolean("manualConfirmed", false));
            ret.put("token", o.optString("token", ""));
            ret.put("cookie", o.optString("cookie", ""));
            ret.put("url", o.optString("url", ""));
            ret.put("reused", o.optBoolean("reused", false));
            ret.put("fresh", o.optBoolean("fresh", true));
            JSONArray domains = o.optJSONArray("domains");
            JSArray arr = new JSArray();
            if (domains != null) {
                for (int i = 0; i < domains.length(); i++) {
                    try {
                        arr.put(domains.getString(i));
                    } catch (Exception ignored) {
                    }
                }
            }
            ret.put("domains", arr);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("登录结果解析失败", e);
        }
    }
}
