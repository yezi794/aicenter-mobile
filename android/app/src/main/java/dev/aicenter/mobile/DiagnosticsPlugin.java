package dev.aicenter.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** 诊断桥：读取/清空最近一次崩溃日志（帮用户反馈闪退，不传任何凭据）。 */
@CapacitorPlugin(name = "Diagnostics")
public class DiagnosticsPlugin extends Plugin {

    @PluginMethod
    public void lastCrash(PluginCall call) {
        JSObject ret = new JSObject();
        String text = CrashLog.read(getContext());
        ret.put("text", text == null ? "" : text);
        ret.put("has", text != null && !text.isEmpty());
        call.resolve(ret);
    }

    @PluginMethod
    public void clearCrash(PluginCall call) {
        CrashLog.clear(getContext());
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }
}
