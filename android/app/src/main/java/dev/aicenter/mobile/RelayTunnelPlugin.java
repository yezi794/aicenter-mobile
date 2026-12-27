package dev.aicenter.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * 公网共享：手机主动长轮询云中转（Cloudflare Tunnel → 云服务器 relay），
 * 领到任务就在本机 127.0.0.1:<网关端口> 上执行，再把结果推回去。
 *
 * 手机不开任何入站端口、不需要 root、不占 VPN；凭据始终留在本机 KeyStore 加密的保险箱里，
 * 中转只转发字节，不解析也不落盘。
 */
@CapacitorPlugin(name = "RelayTunnel")
public class RelayTunnelPlugin extends Plugin {

    public static final String PREFS = "aicenter_relay";
    public static final String KEY_BASE = "baseUrl";
    public static final String KEY_TOKEN = "relayToken";
    public static final String KEY_PUBLIC = "publicKey";
    public static final String KEY_ENABLED = "enabled";

    private static final int MAX_BODY = 8 * 1024 * 1024;

    private volatile boolean running;
    private volatile boolean online;
    private volatile String lastError = "";
    private volatile long lastPollAt;
    private volatile long served;
    private volatile long failed;
    private Thread worker;

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    @Override
    public void load() {
        if (!baseUrl().isEmpty() && !relayToken().isEmpty() && prefs().getBoolean(KEY_ENABLED, false)) {
            startWorker();
        }
    }

    private String baseUrl() {
        return trimSlash(prefs().getString(KEY_BASE, ""));
    }

    private String relayToken() {
        return prefs().getString(KEY_TOKEN, "");
    }

    private String publicKey() {
        return prefs().getString(KEY_PUBLIC, "");
    }

    private static String trimSlash(String v) {
        String out = v == null ? "" : v.trim();
        while (out.endsWith("/")) out = out.substring(0, out.length() - 1);
        return out;
    }

    private JSObject statusObject() {
        JSObject out = new JSObject();
        out.put("running", running);
        out.put("online", online);
        out.put("baseUrl", baseUrl());
        out.put("relayToken", relayToken());
        out.put("publicKey", publicKey());
        out.put("publicBaseUrl", baseUrl().isEmpty() ? "" : baseUrl() + "/v1");
        out.put("served", served);
        out.put("failed", failed);
        out.put("lastError", lastError);
        out.put("lastPollAgoMs", lastPollAt > 0 ? System.currentTimeMillis() - lastPollAt : -1);
        return out;
    }

    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(statusObject());
    }

    @PluginMethod
    public void configure(PluginCall call) {
        String base = trimSlash(call.getString("baseUrl", baseUrl()));
        String token = call.getString("relayToken", relayToken());
        String pub = call.getString("publicKey", publicKey());
        Boolean enabled = call.getBoolean("enabled", prefs().getBoolean(KEY_ENABLED, false));
        prefs().edit()
                .putString(KEY_BASE, base == null ? "" : base)
                .putString(KEY_TOKEN, token == null ? "" : token.trim())
                .putString(KEY_PUBLIC, pub == null ? "" : pub.trim())
                .putBoolean(KEY_ENABLED, enabled != null && enabled)
                .apply();
        if (enabled != null && enabled) startWorker();
        else stopWorker();
        call.resolve(statusObject());
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (baseUrl().isEmpty() || relayToken().isEmpty()) {
            call.reject("先在 App 里填好中转地址和通道令牌");
            return;
        }
        prefs().edit().putBoolean(KEY_ENABLED, true).apply();
        startWorker();
        call.resolve(statusObject());
    }

    @PluginMethod
    public void stop(PluginCall call) {
        prefs().edit().putBoolean(KEY_ENABLED, false).apply();
        stopWorker();
        call.resolve(statusObject());
    }

    /** 探一下中转是否活着（顺带看服务器认为手机在不在线）。 */
    @PluginMethod
    public void probe(PluginCall call) {
        final String base = baseUrl();
        if (base.isEmpty()) {
            call.reject("还没填中转地址");
            return;
        }
        new Thread(() -> {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(base + "/health").openConnection();
                c.setConnectTimeout(10_000);
                c.setReadTimeout(15_000);
                c.setRequestMethod("GET");
                int code = c.getResponseCode();
                String body = new String(readAll(code >= 400 ? c.getErrorStream() : c.getInputStream()), StandardCharsets.UTF_8);
                JSObject out = statusObject();
                out.put("httpStatus", code);
                out.put("serverHealth", body);
                call.resolve(out);
            } catch (Exception e) {
                call.reject("连不上中转：" + e.getMessage(), e);
            }
        }, "relay-probe").start();
    }

    private void startWorker() {
        if (running) return;
        running = true;
        lastError = "";
        worker = new Thread(this::loop, "relay-tunnel");
        worker.setDaemon(true);
        worker.start();
    }

    private void stopWorker() {
        running = false;
        online = false;
        Thread t = worker;
        worker = null;
        if (t != null) t.interrupt();
    }

    private void loop() {
        while (running) {
            try {
                JSONObject job = pull();
                if (job == null) {
                    online = true;
                    continue;
                }
                online = true;
                try {
                    handle(job);
                } catch (Exception one) {
                    failed += 1;
                    lastError = "处理任务失败：" + one.getMessage();
                    pushError(job.optString("id", ""), lastError);
                }
            } catch (Exception e) {
                online = false;
                lastError = e.getMessage() == null ? e.toString() : e.getMessage();
                try {
                    Thread.sleep(1500);
                } catch (InterruptedException stop) {
                    return;
                }
            }
        }
    }

    /** 长轮询领任务；服务器 25s 没活儿会回 {"job":null}。 */
    private JSONObject pull() throws IOException {
        String base = baseUrl();
        String token = relayToken();
        if (base.isEmpty() || token.isEmpty()) throw new IOException("没配置中转地址或令牌");
        HttpURLConnection c = (HttpURLConnection) new URL(base + "/_relay/pull").openConnection();
        c.setConnectTimeout(20_000);
        c.setReadTimeout(45_000);
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setFixedLengthStreamingMode(0);
        c.setRequestProperty("x-relay-token", token);
        c.setRequestProperty("Content-Type", "application/json");
        int code = c.getResponseCode();
        lastPollAt = System.currentTimeMillis();
        String body = new String(readAll(code >= 400 ? c.getErrorStream() : c.getInputStream()), StandardCharsets.UTF_8);
        if (code == 401) throw new IOException("中转令牌不对（401）");
        if (code >= 400) throw new IOException("中转返回 HTTP " + code);
        try {
            return new JSONObject(body).optJSONObject("job");
        } catch (org.json.JSONException bad) {
            throw new IOException("中转回了非 JSON：" + body.substring(0, Math.min(120, body.length())));
        }
    }

    private void handle(JSONObject job) throws IOException {
        String id = job.optString("id", "");
        String method = job.optString("method", "POST");
        String path = job.optString("path", "/v1/models");
        JSONObject headers = job.optJSONObject("headers");
        String bodyB64 = job.optString("bodyB64", "");
        byte[] body = bodyB64.isEmpty() ? new byte[0] : Base64.decode(bodyB64, Base64.DEFAULT);

        int status;
        byte[] responseBody;
        String contentType = "application/json; charset=utf-8";
        try {
            // 网关端口 / 本机 Key 都在网关自己的 prefs 里，别读本插件的
            int port = getContext().getSharedPreferences(AiGatewayPlugin.PREFS, Context.MODE_PRIVATE)
                    .getInt(AiGatewayPlugin.KEY_PORT, AiGatewayPlugin.DEFAULT_PORT);
            String local = AiGatewayPlugin.ensureLocalKey(getContext());
            HttpURLConnection c = (HttpURLConnection) new URL("http://127.0.0.1:" + port + path).openConnection();
            c.setConnectTimeout(15_000);
            c.setReadTimeout(180_000);
            c.setRequestMethod(method);
            c.setRequestProperty("User-Agent", "AICenter-Relay/1.0");
            String ct = headers == null ? "application/json" : headers.optString("content-type", "application/json");
            c.setRequestProperty("Content-Type", ct);
            c.setRequestProperty("Accept", headers == null ? "application/json" : headers.optString("accept", "application/json"));
            // 用本机 Key 打通本机网关；公网那串 Key 只在中转那头校验，从不等于本机 Key
            c.setRequestProperty("Authorization", "Bearer " + local);
            if (body.length > 0) {
                c.setDoOutput(true);
                c.setFixedLengthStreamingMode(body.length);
                try (OutputStream os = c.getOutputStream()) {
                    os.write(body);
                }
            }
            status = c.getResponseCode();
            String type = c.getContentType();
            if (type != null && !type.isEmpty()) contentType = type;
            InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
            responseBody = in == null ? new byte[0] : readAll(in);
        } catch (Exception e) {
            failed += 1;
            lastError = "本机网关没响应：" + e.getMessage();
            pushError(id, lastError);
            return;
        }

        if (status >= 400) failed += 1;
        else served += 1;
        pushResult(id, status, contentType, responseBody);
    }

    private void pushResult(String id, int status, String contentType, byte[] body) {
        try {
            JSONObject payload = new JSONObject();
            payload.put("id", id);
            payload.put("status", status);
            JSONObject headers = new JSONObject();
            headers.put("content-type", contentType);
            payload.put("headers", headers);
            payload.put("bodyB64", Base64.encodeToString(body, Base64.NO_WRAP));
            push(payload.toString());
        } catch (Exception e) {
            failed += 1;
            lastError = "回传结果失败：" + e.getMessage();
        }
    }

    private void pushError(String id, String message) {
        try {
            JSONObject payload = new JSONObject();
            payload.put("id", id);
            payload.put("error", message == null ? "未知错误" : message);
            push(payload.toString());
        } catch (Exception ignored) {
            // 连错误都推不回去就等下一次轮询
        }
    }

    private void push(String json) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(baseUrl() + "/_relay/push").openConnection();
        c.setConnectTimeout(20_000);
        c.setReadTimeout(30_000);
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        c.setRequestProperty("x-relay-token", relayToken());
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        c.setFixedLengthStreamingMode(bytes.length);
        try (OutputStream os = c.getOutputStream()) {
            os.write(bytes);
        }
        int code = c.getResponseCode();
        drain(code >= 400 ? c.getErrorStream() : c.getInputStream());
        if (code >= 400) throw new IOException("回传被拒 HTTP " + code);
    }

    private static byte[] readAll(InputStream in) throws IOException {
        if (in == null) return new byte[0];
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        int total = 0;
        while ((n = in.read(buf)) != -1) {
            total += n;
            if (total > MAX_BODY) break;
            out.write(buf, 0, n);
        }
        in.close();
        return out.toByteArray();
    }

    private static void drain(InputStream in) {
        try {
            readAll(in);
        } catch (IOException ignored) {
        }
    }
}
