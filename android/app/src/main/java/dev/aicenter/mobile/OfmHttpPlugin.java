package dev.aicenter.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.GZIPInputStream;

/**
 * 给 OFM 免费通道用的原生 HTTP。
 *
 * 为什么需要它：WebView 里的 fetch 受 CORS 限制，上游 `opencode.ai` 只给 GET 回
 * `access-control-allow-origin: *`，OPTIONS 预检直接 404 —— 带 authorization 等自定义头的
 * POST/GET 在网页里一律被浏览器拦成「连不上网络」。原生请求没有 CORS，问题就没了。
 *
 * 两个方法：
 *  - text：普通请求，整段返回；
 *  - start/chunk/done：流式（SSE），边读边通过 notifyListeners 推给 JS。
 */
@CapacitorPlugin(name = "OfmHttp")
public class OfmHttpPlugin extends Plugin {

    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final Map<String, HttpURLConnection> live = new ConcurrentHashMap<>();

    private static HttpURLConnection open(String url, String method, JSONObject headers, String body, int timeoutMs)
            throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setRequestMethod(method == null || method.isEmpty() ? "GET" : method.toUpperCase(java.util.Locale.ROOT));
        conn.setConnectTimeout(20000);
        conn.setReadTimeout(Math.max(20000, timeoutMs));
        conn.setInstanceFollowRedirects(true);
        conn.setRequestProperty("accept-encoding", "gzip");
        if (headers != null) {
            Iterator<String> keys = headers.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                String value = headers.optString(key, null);
                if (value != null && !"accept-encoding".equalsIgnoreCase(key)) conn.setRequestProperty(key, value);
            }
        }
        if (body != null) {
            conn.setDoOutput(true);
            byte[] payload = body.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
                out.flush();
            }
        }
        return conn;
    }

    private static InputStream bodyStream(HttpURLConnection conn) throws IOException {
        InputStream raw = conn.getResponseCode() >= 400 ? conn.getErrorStream() : conn.getInputStream();
        if (raw == null) return null;
        String encoding = conn.getContentEncoding();
        return encoding != null && encoding.toLowerCase(java.util.Locale.ROOT).contains("gzip")
                ? new GZIPInputStream(raw)
                : raw;
    }

    private static String readAll(InputStream in) throws IOException {
        if (in == null) return "";
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int read;
        while ((read = in.read(chunk)) > 0) buffer.write(chunk, 0, read);
        return buffer.toString("UTF-8");
    }

    private static JSONObject headersOf(PluginCall call) {
        JSObject headers = call.getObject("headers");
        return headers == null ? new JSONObject() : headers;
    }

    @PluginMethod
    public void text(PluginCall call) {
        final String url = call.getString("url");
        final String method = call.getString("method", "GET");
        final JSONObject headers = headersOf(call);
        final String body = call.getString("body");
        final int timeout = call.getInt("timeout", 30000);
        if (url == null || url.isEmpty()) {
            call.reject("url 不能为空");
            return;
        }
        pool.execute(() -> {
            HttpURLConnection conn = null;
            try {
                conn = open(url, method, headers, body, timeout);
                int status = conn.getResponseCode();
                String text = readAll(bodyStream(conn));
                JSObject out = new JSObject();
                out.put("status", status);
                out.put("text", text);
                call.resolve(out);
            } catch (Exception error) {
                call.reject(error.getClass().getSimpleName() + ": " + error.getMessage(), error);
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    @PluginMethod
    public void start(PluginCall call) {
        final String id = call.getString("id");
        final String url = call.getString("url");
        final String method = call.getString("method", "POST");
        final JSONObject headers = headersOf(call);
        final String body = call.getString("body");
        final int timeout = call.getInt("timeout", 180000);
        if (id == null || url == null) {
            call.reject("id/url 不能为空");
            return;
        }
        pool.execute(() -> {
            HttpURLConnection conn = null;
            try {
                conn = open(url, method, headers, body, timeout);
                live.put(id, conn);
                int status = conn.getResponseCode();
                InputStream in = bodyStream(conn);
                if (in == null) throw new IOException("空响应（HTTP " + status + "）");
                BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
                String line;
                while ((line = reader.readLine()) != null) {
                    JSObject payload = new JSObject();
                    payload.put("id", id);
                    payload.put("text", line + "\n");
                    notifyListeners("chunk", payload);
                }
                JSObject done = new JSObject();
                done.put("id", id);
                done.put("status", status);
                notifyListeners("done", done);
            } catch (Exception error) {
                JSObject fail = new JSObject();
                fail.put("id", id);
                fail.put("status", 0);
                fail.put("message", error.getClass().getSimpleName() + ": " + error.getMessage());
                notifyListeners("fail", fail);
            } finally {
                live.remove(id);
                if (conn != null) conn.disconnect();
            }
        });
        JSObject accepted = new JSObject();
        accepted.put("id", id);
        call.resolve(accepted);
    }

    @PluginMethod
    public void abort(PluginCall call) {
        String id = call.getString("id");
        HttpURLConnection conn = id == null ? null : live.remove(id);
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
                // 断开失败无所谓，JS 侧已经把这一路标记成取消
            }
        }
        call.resolve();
    }
}
