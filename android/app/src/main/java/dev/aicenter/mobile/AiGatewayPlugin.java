package dev.aicenter.mobile;

import android.content.Context;
import android.content.SharedPreferences;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.UUID;

import dev.aicenter.mobile.gateway.GatewayServer;

/**
 * 本机 OpenAI 兼容网关的桥（P3）。
 *
 * 手机里直接跑一个 /v1：外部客户端（别的 App、电脑上的编辑器、局域网里的设备）填
 * `http://127.0.0.1:8787/v1` 加本机 Key 就能用，不需要任何电脑端程序。
 *
 * 渠道清单由界面推过来（Tab 分隔的配置串），存在 SharedPreferences；
 * 每次请求都重新读快照，改配置不用重启服务。
 */
@CapacitorPlugin(name = "AiGateway")
public class AiGatewayPlugin extends Plugin {

    public static final String PREFS = "aicenter_gateway";
    public static final String KEY_CHANNELS = "channels";
    public static final String KEY_PORT = "port";
    public static final String KEY_LOCAL = "localKey";
    public static final String KEY_LAN = "lan";
    /** 外部客户端（别的 App / 电脑）打本机 /v1 的调用账本，环形保留最近 400 条。 */
    public static final String KEY_USAGE = "usageLog";
    private static final int USAGE_CAP = 400;
    private static final Object USAGE_LOCK = new Object();
    public static final int DEFAULT_PORT = 8787;

    private GatewayServer server;

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static String ensureLocalKey(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String key = prefs.getString(KEY_LOCAL, "");
        if (key == null || key.isEmpty()) {
            key = newKey();
            prefs.edit().putString(KEY_LOCAL, key).apply();
        }
        return key;
    }

    private static String newKey() {
        return "sk-aicenter-" + randomHex(18);
    }

    public static String randomHex(int bytes) {
        byte[] buffer = new byte[bytes];
        new SecureRandom().nextBytes(buffer);
        StringBuilder out = new StringBuilder(bytes * 2);
        for (byte value : buffer) out.append(String.format(Locale.ROOT, "%02x", value));
        return out.toString();
    }

    private int port() {
        return prefs().getInt(KEY_PORT, DEFAULT_PORT);
    }

    private boolean lan() {
        return prefs().getBoolean(KEY_LAN, false);
    }

    private GatewayServer.Snapshot snapshot() {
        return new GatewayServer.Snapshot() {
            @Override
            public String channelsConfig() {
                return prefs().getString(KEY_CHANNELS, "");
            }

            @Override
            public int port() {
                return AiGatewayPlugin.this.port();
            }

            @Override
            public String localKey() {
                return ensureLocalKey(getContext());
            }

            @Override
            public boolean bindLan() {
                return AiGatewayPlugin.this.lan();
            }
        };
    }

    private synchronized GatewayServer ensureServer() {
        if (server == null) {
            server = new GatewayServer(snapshot(), new GatewayServer.Sink() {
                @Override
                public void onCall(String channelId, String model, long prompt, long completion, long total,
                                   Double credits, boolean failed, boolean usageKnown) {
                    appendUsage(channelId, model, prompt, completion, total, credits, failed, usageKnown);
                }
            });
        }
        return server;
    }

    /** 记一条外部调用；App 内对话自己记（会带 x-aicenter-source: app-chat 头），不进这里，避免重复。 */
    private void appendUsage(String channelId, String model, long prompt, long completion, long total,
                             Double credits, boolean failed, boolean usageKnown) {
        synchronized (USAGE_LOCK) {
            JSONArray rows = readUsageArray();
            JSONObject row = new JSONObject();
            try {
                row.put("at", System.currentTimeMillis());
                row.put("source", "gateway");
                row.put("requestId", "gw-" + UUID.randomUUID().toString());
                row.put("provider", channelId == null ? "" : channelId);
                row.put("account", "外部客户端");
                // 外部客户端未绑定具体本机账号：accountId 留空，自动入账绝不会乱扣；单位明确时才允许人工核对
                row.put("creditUnit", credits != null ? "credit" : JSONObject.NULL);
                row.put("traceVersion", 1);
                row.put("model", model == null ? "" : model);
                row.put("usageKnown", usageKnown);
                row.put("prompt", usageKnown ? (Object) Long.valueOf(prompt) : JSONObject.NULL);
                row.put("completion", usageKnown ? (Object) Long.valueOf(completion) : JSONObject.NULL);
                row.put("total", usageKnown ? (Object) Long.valueOf(total) : JSONObject.NULL);
                if (credits == null) row.put("credits", JSONObject.NULL);
                else row.put("credits", credits.doubleValue());
                row.put("failed", failed);
            } catch (JSONException ignored) {
                return;
            }
            JSONArray next = new JSONArray();
            next.put(row);
            for (int i = 0; i < rows.length() && i < USAGE_CAP - 1; i++) next.put(rows.opt(i));
            prefs().edit().putString(KEY_USAGE, next.toString()).apply();
        }
    }

    private JSONArray readUsageArray() {
        try {
            return new JSONArray(prefs().getString(KEY_USAGE, "[]"));
        } catch (JSONException error) {
            return new JSONArray();
        }
    }

    /** 外部调用账本（用量页合并展示）。 */
    @PluginMethod
    public void usageLog(PluginCall call) {
        synchronized (USAGE_LOCK) {
            JSObject out = new JSObject();
            try {
                out.put("entries", new JSONArray(prefs().getString(KEY_USAGE, "[]")));
            } catch (JSONException error) {
                out.put("entries", new JSONArray());
            }
            call.resolve(out);
        }
    }

    @PluginMethod
    public void clearUsageLog(PluginCall call) {
        prefs().edit().remove(KEY_USAGE).apply();
        call.resolve(new JSObject().put("ok", true));
    }

    private JSObject statusObject() {
        GatewayServer current = ensureServer();
        int p = current.isRunning() ? current.port() : port();
        JSObject out = new JSObject();
        out.put("running", current.isRunning());
        out.put("port", p);
        out.put("lan", lan());
        out.put("baseUrl", "http://127.0.0.1:" + p + "/v1");
        out.put("lanBaseUrl", lan() ? "http://" + localIpv4() + ":" + p + "/v1" : "");
        out.put("localKey", ensureLocalKey(getContext()));
        out.put("requests", current.requestCount());
        out.put("failures", current.failureCount());
        out.put("lastError", current.lastError());
        return out;
    }

    /** 本机在 WiFi 里的地址（局域网模式给别的设备填）。拿不到就空串。 */
    private String localIpv4() {
        try {
            java.util.Enumeration<java.net.NetworkInterface> ifaces =
                    java.net.NetworkInterface.getNetworkInterfaces();
            while (ifaces.hasMoreElements()) {
                java.net.NetworkInterface ni = ifaces.nextElement();
                if (!ni.isUp() || ni.isLoopback()) continue;
                String name = ni.getName() == null ? "" : ni.getName().toLowerCase(Locale.ROOT);
                if (name.startsWith("rmnet") || name.startsWith("dummy")) continue;
                java.util.Enumeration<java.net.InetAddress> addrs = ni.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    java.net.InetAddress addr = addrs.nextElement();
                    if (addr instanceof java.net.Inet4Address && !addr.isLoopbackAddress()) {
                        String host = addr.getHostAddress();
                        if (host != null && !host.isEmpty()) return host;
                    }
                }
            }
        } catch (Exception ignored) {
            // 拿不到就空串，界面会提示改用 127.0.0.1
        }
        return "";
    }

    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(statusObject());
    }

    @PluginMethod
    public void configure(PluginCall call) {
        String channels = call.getString("channels", "");
        Integer nextPort = call.getInt("port", port());
        Boolean nextLan = call.getBoolean("lan", lan());
        prefs().edit()
                .putString(KEY_CHANNELS, channels == null ? "" : channels)
                .putInt(KEY_PORT, nextPort == null || nextPort <= 0 ? DEFAULT_PORT : nextPort)
                .putBoolean(KEY_LAN, nextLan != null && nextLan)
                .apply();
        GatewayServer current = ensureServer();
        try {
            if (current.isRunning()) current.restart();
            else current.start();
            call.resolve(statusObject());
        } catch (IOException error) {
            call.reject("本机服务起不来（端口可能被别的程序占用）：" + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void start(PluginCall call) {
        try {
            ensureServer().start();
            call.resolve(statusObject());
        } catch (IOException error) {
            call.reject("本机服务起不来（端口可能被别的程序占用）：" + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        ensureServer().stop();
        call.resolve(statusObject());
    }

    @PluginMethod
    public void regenerateKey(PluginCall call) {
        prefs().edit().putString(KEY_LOCAL, newKey()).apply();
        JSObject out = statusObject();
        out.put("localKey", prefs().getString(KEY_LOCAL, ""));
        call.resolve(out);
    }

    /** 应用启动就拉起来：别的 App 直接连 127.0.0.1 也能用，不必先手动开。 */
    @Override
    public void load() {
        try {
            ensureServer().start();
        } catch (IOException ignored) {
            // 端口被占用等情况由「网关」页状态卡提示
        }
    }
}
