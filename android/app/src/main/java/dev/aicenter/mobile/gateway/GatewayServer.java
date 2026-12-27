package dev.aicenter.mobile.gateway;

import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 手机里的聚合网关：在本机 127.0.0.1 上开一个 OpenAI 兼容的 /v1，
 * 把请求按模型名转给某一家上游（各家 Key 都存在本机），流式原样转发。
 *
 * 只依赖 JDK，不碰 Android API —— 单元测试直接在 JVM 上就能跑（见 src/test）。
 */
public final class GatewayServer {

    /** 每次请求都重新读，UI 改配置不用重启服务。 */
    public interface Snapshot {
        String channelsConfig();

        int port();

        String localKey();

        /** true = 绑 0.0.0.0（同 WiFi 的其他设备能连）；false = 只绑 127.0.0.1。 */
        boolean bindLan();
    }

    /** 每次调用结束回报真实用量（token / 上游回的积分），给本机账本用。 */
    public interface Sink {
        void onCall(String channelId, String model, long prompt, long completion, long total,
                    Double credits, boolean failed, boolean usageKnown);
    }

    private static final Pattern MODEL_PATTERN = Pattern.compile("\"model\"\\s*:\\s*\"([^\"]*)\"");
    private static final Pattern STREAM_PATTERN = Pattern.compile("\"stream\"\\s*:\\s*true");
    private static final Pattern PROMPT_TOKENS = Pattern.compile("\"prompt_tokens\"\\s*:\\s*(\\d+)");
    private static final Pattern COMPLETION_TOKENS = Pattern.compile("\"completion_tokens\"\\s*:\\s*(\\d+)");
    private static final Pattern TOTAL_TOKENS = Pattern.compile("\"total_tokens\"\\s*:\\s*(\\d+)");
    private static final Pattern CREDITS = Pattern.compile("\"(?:credits|credit|credits_used|cost_credits|points|total_credits)\"\\s*:\\s*(-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)(?![\\d.eE+-])");

    private final Snapshot snapshot;
    private final Sink sink;
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private final AtomicLong requests = new AtomicLong();
    private final AtomicLong failures = new AtomicLong();

    private volatile ServerSocket serverSocket;
    private volatile boolean running;
    private volatile String lastError = "";
    private volatile int boundPort;
    private Thread acceptor;

    public GatewayServer(Snapshot snapshot) {
        this(snapshot, null);
    }

    public GatewayServer(Snapshot snapshot, Sink sink) {
        this.snapshot = snapshot;
        this.sink = sink;
    }

    /**
     * 从响应体里抠用量：取最后一个含 token 字段的完整 usage 对象，三个字段整组来自同一个对象，
     * 绝不对流式多个 usage 块的 prompt/completion/total 分别取最大值拼出不存在的一行。
     */
    private void report(String channelId, String model, String body, boolean failed) {
        Sink target = sink;
        if (target == null) return;
        if (body == null || body.isEmpty()) {
            target.onCall(channelId, model, 0, 0, 0, null, failed, false);
            return;
        }
        String usageObj = lastUsageObject(body);
        boolean usageKnown = usageObj != null;
        long prompt = 0;
        long completion = 0;
        long total = 0;
        if (usageKnown) {
            prompt = firstNumber(PROMPT_TOKENS, usageObj);
            completion = firstNumber(COMPLETION_TOKENS, usageObj);
            total = firstNumber(TOTAL_TOKENS, usageObj);
            if (total == 0 && (prompt > 0 || completion > 0)) total = prompt + completion;
        } else if (PROMPT_TOKENS.matcher(body).find() || COMPLETION_TOKENS.matcher(body).find() || TOTAL_TOKENS.matcher(body).find()) {
            // 兜底：少数上游不用 usage 包裹直接平铺 token 字段
            usageKnown = true;
            prompt = number(PROMPT_TOKENS, body);
            completion = number(COMPLETION_TOKENS, body);
            total = number(TOTAL_TOKENS, body);
            if (total == 0 && (prompt > 0 || completion > 0)) total = prompt + completion;
        }
        Double credits = null;
        // 积分只认明确的积分字段（cost/usd 是金额，不当积分）；支持科学计数法，流式多块取最后一块的最终值
        Matcher m = CREDITS.matcher(body);
        while (m.find()) {
            try { credits = Double.valueOf(m.group(1)); } catch (NumberFormatException ignored) { }
        }
        target.onCall(channelId, model, prompt, completion, total, credits, failed, usageKnown);
    }

    /** 提取所有 "usage":{...} 完整对象中最后一个含 token 字段的子串（括号配平，跳过字符串内括号）。 */
    private static String lastUsageObject(String body) {
        Matcher m = Pattern.compile("\"usage\"\\s*:\\s*\\{").matcher(body);
        String found = null;
        while (m.find()) {
            int openIdx = m.end() - 1;
            int depth = 0;
            boolean inStr = false;
            boolean esc = false;
            for (int i = openIdx; i < body.length(); i++) {
                char c = body.charAt(i);
                if (inStr) {
                    if (esc) esc = false;
                    else if (c == '\\') esc = true;
                    else if (c == '"') inStr = false;
                    continue;
                }
                if (c == '"') { inStr = true; continue; }
                if (c == '{') depth++;
                else if (c == '}') {
                    depth--;
                    if (depth == 0) {
                        String cand = body.substring(openIdx, i + 1);
                        if (PROMPT_TOKENS.matcher(cand).find() || COMPLETION_TOKENS.matcher(cand).find() || TOTAL_TOKENS.matcher(cand).find()) {
                            found = cand;
                        }
                        break;
                    }
                }
            }
        }
        return found;
    }

    private static long firstNumber(Pattern pattern, String text) {
        Matcher matcher = pattern.matcher(text);
        if (!matcher.find()) return 0;
        try { return Long.parseLong(matcher.group(1)); } catch (NumberFormatException e) { return 0; }
    }

    private static long number(Pattern pattern, String body) {
        Matcher matcher = pattern.matcher(body);
        long best = 0;
        while (matcher.find()) {
            try {
                long v = Long.parseLong(matcher.group(1));
                if (v > best) best = v;
            } catch (NumberFormatException ignored) { }
        }
        return best;
    }

    public synchronized int start() throws IOException {
        if (running) return boundPort;
        ServerSocket socket = new ServerSocket();
        socket.setReuseAddress(true);
        boolean lan = snapshot.bindLan();
        String host = lan ? "0.0.0.0" : "127.0.0.1";
        socket.bind(new InetSocketAddress(InetAddress.getByName(host), snapshot.port()));
        serverSocket = socket;
        boundPort = socket.getLocalPort();
        running = true;
        lastError = "";
        acceptor = new Thread(() -> acceptLoop(socket), "aigo-gateway-accept");
        acceptor.setDaemon(true);
        acceptor.start();
        return boundPort;
    }

    public synchronized void stop() {
        running = false;
        ServerSocket socket = serverSocket;
        serverSocket = null;
        if (socket != null) {
            try {
                socket.close();
            } catch (IOException ignored) {
                // 关掉就行
            }
        }
    }

    public synchronized void restart() throws IOException {
        stop();
        start();
    }

    public boolean isRunning() {
        return running;
    }

    public int port() {
        return boundPort;
    }

    public long requestCount() {
        return requests.get();
    }

    public long failureCount() {
        return failures.get();
    }

    public String lastError() {
        return lastError;
    }

    private void acceptLoop(ServerSocket socket) {
        while (running) {
            try {
                Socket client = socket.accept();
                workers.execute(() -> handle(client));
            } catch (IOException error) {
                if (running) {
                    lastError = "接受连接失败：" + error.getMessage();
                }
                return;
            }
        }
    }

    private void handle(Socket client) {
        try (Socket socket = client) {
            socket.setSoTimeout(60_000);
            InputStream in = socket.getInputStream();
            BufferedOutputStream out = new BufferedOutputStream(socket.getOutputStream());

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) return;
            String[] bits = requestLine.split(" ");
            if (bits.length < 2) return;
            String method = bits[0].toUpperCase(Locale.ROOT);
            String target = bits[1];

            Map<String, String> headers = new LinkedHashMap<>();
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    headers.put(line.substring(0, colon).trim().toLowerCase(Locale.ROOT), line.substring(colon + 1).trim());
                }
            }
            byte[] body = readBody(in, headers);

            String path = target;
            int query = path.indexOf('?');
            if (query >= 0) path = path.substring(0, query);
            if (path.length() > 1 && path.endsWith("/")) path = path.substring(0, path.length() - 1);

            if ("OPTIONS".equals(method)) {
                writeSimple(out, 204, "application/json; charset=utf-8", corsHeaders(), new byte[0], false);
                return;
            }

            if ("GET".equals(method) && ("/health".equals(path) || "/".equals(path))) {
                List<Channel> channels = Channel.parseAll(snapshot.channelsConfig());
                int usable = 0;
                for (Channel channel : channels) if (channel.usable()) usable++;
                writeSimple(out, 200, "application/json; charset=utf-8", corsHeaders(),
                        utf8("{\"ok\":true,\"app\":\"AIGo\",\"channels\":" + channels.size()
                                + ",\"usable\":" + usable
                                + ",\"requests\":" + requests.get()
                                + ",\"failures\":" + failures.get() + "}"), false);
                return;
            }

            String key = snapshot.localKey();
            if (key != null && !key.isEmpty() && !authorized(headers, key)) {
                writeSimple(out, 401, "application/json; charset=utf-8", corsHeaders(),
                        utf8(errorJson("API Key 不对：请在应用「网关」页复制本机 Key，用 Authorization: Bearer <key>")), false);
                return;
            }

            if ("GET".equals(method) && ("/v1/models".equals(path) || "/models".equals(path))) {
                writeSimple(out, 200, "application/json; charset=utf-8", corsHeaders(), utf8(modelsJson()), false);
                return;
            }

            if ("POST".equals(method) && ("/v1/chat/completions".equals(path) || "/chat/completions".equals(path))) {
                requests.incrementAndGet();
                boolean record = !"app-chat".equalsIgnoreCase(headers.get("x-aicenter-source"));
                forwardChat(out, headers, body, record);
                return;
            }

            writeSimple(out, 404, "application/json; charset=utf-8", corsHeaders(),
                    utf8(errorJson("没有这个接口：" + method + " " + path + "，可用：GET /v1/models、POST /v1/chat/completions")), false);
        } catch (IOException error) {
            lastError = String.valueOf(error.getMessage());
        } catch (RuntimeException error) {
            lastError = String.valueOf(error.getMessage());
        }
    }

    private boolean authorized(Map<String, String> headers, String key) {
        String auth = headers.get("authorization");
        if (auth != null && auth.toLowerCase(Locale.ROOT).startsWith("bearer ")) {
            return auth.substring(7).trim().equals(key);
        }
        String apiKey = headers.get("x-api-key");
        return apiKey != null && apiKey.trim().equals(key);
    }

    /** 合并所有已启用渠道的模型，对外用「渠道id/模型名」，避免几十家重名。 */
    private String modelsJson() {
        List<Channel> channels = Channel.parseAll(snapshot.channelsConfig());
        StringBuilder out = new StringBuilder("{\"object\":\"list\",\"data\":[");
        boolean first = true;
        for (Channel channel : channels) {
            if (!channel.usable()) continue;
            for (String model : channel.models) {
                if (!first) out.append(',');
                first = false;
                out.append("{\"id\":\"").append(json(channel.id + "/" + model))
                        .append("\",\"object\":\"model\",\"owned_by\":\"").append(json(channel.id))
                        .append("\",\"name\":\"").append(json(model)).append("\"}");
            }
        }
        return out.append("]}").toString();
    }

    private void forwardChat(OutputStream out, Map<String, String> headers, byte[] body, boolean record) throws IOException {
        String payload = new String(body, StandardCharsets.UTF_8);
        String requested = extract(payload, MODEL_PATTERN);
        boolean wantsStream = STREAM_PATTERN.matcher(payload).find();
        List<Channel> channels = Channel.parseAll(snapshot.channelsConfig());

        Resolved resolved = resolve(channels, requested);
        if (resolved == null) {
            failures.incrementAndGet();
            String hint = channels.isEmpty()
                    ? "还没有任何已启用的渠道，先在「渠道」页把某家打开并填 Key"
                    : "没有渠道提供模型「" + requested + "」，检查模型名或先启用对应渠道";
            writeSimple(out, 404, "application/json; charset=utf-8", corsHeaders(), utf8(errorJson(hint)), false);
            return;
        }

        Channel channel = resolved.channel;
        String upstreamBody = payload;
        if (resolved.rewriteModel) {
            upstreamBody = MODEL_PATTERN.matcher(payload).replaceFirst(
                    Matcher.quoteReplacement("\"model\":\"" + resolved.model + "\""));
        }

        HttpURLConnection connection = null;
        try {
            URL url = new URL(channel.url("/chat/completions"));
            connection = (HttpURLConnection) url.openConnection();
            connection.setConnectTimeout(20_000);
            connection.setReadTimeout(180_000);
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setRequestProperty("Accept", wantsStream ? "text/event-stream" : "application/json");
            connection.setRequestProperty("User-Agent", "AICenter/1.0 (Android)");
            if (!channel.apiKey.isEmpty()) {
                connection.setRequestProperty("Authorization", "Bearer " + channel.apiKey);
            }
            byte[] bytes = upstreamBody.getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream requestBody = connection.getOutputStream()) {
                requestBody.write(bytes);
            }

            int status = connection.getResponseCode();
            String contentType = connection.getContentType();
            if (contentType == null || contentType.isEmpty()) {
                contentType = wantsStream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8";
            }
            InputStream upstream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            if (upstream == null) {
                failures.incrementAndGet();
                writeSimple(out, 502, "application/json; charset=utf-8", corsHeaders(),
                        utf8(errorJson("上游 " + channel.name + " 没有任何响应体（HTTP " + status + "）")), false);
                return;
            }

            if (status >= 400) {
                failures.incrementAndGet();
                byte[] errorBody = readAll(upstream);
                lastError = channel.name + " HTTP " + status + "：" + new String(errorBody, StandardCharsets.UTF_8);
                if (record) report(channel.id, resolved.model, new String(errorBody, StandardCharsets.UTF_8), true);
                writeSimple(out, status, contentType, corsHeaders(), errorBody, false);
                return;
            }

            if (wantsStream && contentType.toLowerCase(Locale.ROOT).contains("event-stream")) {
                writeStream(out, upstream, channel, headers, resolved.model, record);
            } else {
                byte[] all = readAll(upstream);
                writeSimple(out, status, contentType, corsHeaders(), all, false);
                if (record) report(channel.id, resolved.model, new String(all, StandardCharsets.UTF_8), false);
            }
        } catch (IOException error) {
            failures.incrementAndGet();
            lastError = channel.name + "：" + error.getMessage();
            writeSimple(out, 502, "application/json; charset=utf-8", corsHeaders(),
                    utf8(errorJson("连不上上游 " + channel.name + "（" + error.getMessage() + "）。检查网络、代理，或到渠道页点一下测试。")), false);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static final class Resolved {
        final Channel channel;
        final String model;
        final boolean rewriteModel;

        Resolved(Channel channel, String model, boolean rewriteModel) {
            this.channel = channel;
            this.model = model;
            this.rewriteModel = rewriteModel;
        }
    }

    /** 解析模型名：先看「渠道id/模型」，再按模型名找唯一一家，最后退给第一个可用渠道。 */
    private Resolved resolve(List<Channel> channels, String requested) {
        if (requested == null || requested.isEmpty()) requested = "";
        int slash = requested.indexOf('/');
        if (slash > 0) {
            String prefix = requested.substring(0, slash);
            String rest = requested.substring(slash + 1);
            for (Channel channel : channels) {
                if (channel.id.equals(prefix) && channel.usable()) return new Resolved(channel, rest, true);
            }
        }
        for (Channel channel : channels) {
            if (channel.usable() && channel.models.contains(requested)) return new Resolved(channel, requested, false);
        }
        for (Channel channel : channels) {
            if (!channel.usable()) continue;
            if (channel.models.isEmpty()) return new Resolved(channel, requested, false);
        }
        for (Channel channel : channels) {
            if (channel.usable()) return new Resolved(channel, requested, false);
        }
        return null;
    }

    private void writeStream(OutputStream out, InputStream upstream, Channel channel, Map<String, String> headers,
                             String model, boolean record) throws IOException {
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 200 OK\r\n");
        head.append("Content-Type: text/event-stream; charset=utf-8\r\n");
        head.append("Cache-Control: no-cache, no-transform\r\n");
        head.append("Transfer-Encoding: chunked\r\n");
        head.append("Connection: close\r\n");
        head.append("X-AIGo-Channel: ").append(channel.id).append("\r\n");
        for (Map.Entry<String, String> entry : corsHeaders().entrySet()) {
            head.append(entry.getKey()).append(": ").append(entry.getValue()).append("\r\n");
        }
        head.append("\r\n");
        out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));

        byte[] buffer = new byte[4096];
        int read;
        StringBuilder tail = new StringBuilder();
        try {
            while ((read = upstream.read(buffer)) != -1) {
                tail.append(new String(buffer, 0, read, StandardCharsets.UTF_8));
                if (tail.length() > 24_000) tail.delete(0, tail.length() - 24_000);
                out.write(Integer.toHexString(read).getBytes(StandardCharsets.ISO_8859_1));
                out.write('\r');
                out.write('\n');
                out.write(buffer, 0, read);
                out.write('\r');
                out.write('\n');
                out.flush();
            }
            out.write("0\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
            if (record) report(channel.id, model, tail.toString(), false);
        } catch (IOException error) {
            // 客户端提前断开（用户点了停止）不算失败
            lastError = "流式转发中断：" + error.getMessage();
            if (record) report(channel.id, model, tail.toString(), true);
        }
    }

    private Map<String, String> corsHeaders() {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Access-Control-Allow-Headers", "authorization, content-type, x-api-key, x-goog-api-key, x-aicenter-source, x-aicenter-request-id");
        headers.put("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        headers.put("Access-Control-Max-Age", "600");
        return headers;
    }

    private void writeSimple(OutputStream out, int status, String contentType, Map<String, String> extra,
                             byte[] body, boolean chunked) throws IOException {
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ").append(status).append(' ').append(reason(status)).append("\r\n");
        head.append("Content-Type: ").append(contentType).append("\r\n");
        head.append("Content-Length: ").append(body.length).append("\r\n");
        head.append("Connection: close\r\n");
        head.append("Cache-Control: no-store\r\n");
        for (Map.Entry<String, String> entry : extra.entrySet()) {
            if (entry.getKey().equalsIgnoreCase("content-type") || entry.getKey().equalsIgnoreCase("content-length")) continue;
            head.append(entry.getKey()).append(": ").append(entry.getValue()).append("\r\n");
        }
        head.append("\r\n");
        out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));
        if (body.length > 0) out.write(body);
        out.flush();
    }

    private static String reason(int status) {
        switch (status) {
            case 200: return "OK";
            case 204: return "No Content";
            case 401: return "Unauthorized";
            case 404: return "Not Found";
            case 429: return "Too Many Requests";
            case 500: return "Internal Server Error";
            case 502: return "Bad Gateway";
            case 503: return "Service Unavailable";
            default: return "Status";
        }
    }

    private static byte[] utf8(String text) {
        return text.getBytes(StandardCharsets.UTF_8);
    }

    private static String errorJson(String message) {
        return "{\"error\":{\"message\":\"" + json(message) + "\",\"type\":\"aicenter_error\"}}";
    }

    /** 最小 JSON 字符串转义（只用于我们自己拼的这几个字段）。 */
    public static String json(String value) {
        if (value == null) return "";
        StringBuilder out = new StringBuilder(value.length() + 8);
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"': out.append("\\\""); break;
                case '\\': out.append("\\\\"); break;
                case '\n': out.append("\\n"); break;
                case '\r': out.append("\\r"); break;
                case '\t': out.append("\\t"); break;
                default:
                    if (c < 0x20) out.append(String.format("\\u%04x", (int) c));
                    else out.append(c);
            }
        }
        return out.toString();
    }

    private static String extract(String payload, Pattern pattern) {
        Matcher matcher = pattern.matcher(payload);
        return matcher.find() ? matcher.group(1) : "";
    }

    private static byte[] readBody(InputStream in, Map<String, String> headers) throws IOException {
        String length = headers.get("content-length");
        int size;
        try {
            size = length == null ? 0 : Integer.parseInt(length.trim());
        } catch (NumberFormatException error) {
            size = 0;
        }
        byte[] body = new byte[Math.max(size, 0)];
        int read = 0;
        while (read < size) {
            int step = in.read(body, read, size - read);
            if (step < 0) break;
            read += step;
        }
        return body;
    }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
        return out.toByteArray();
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(64);
        int current;
        while ((current = in.read()) != -1) {
            if (current == '\n') break;
            if (current != '\r') out.write(current);
            if (out.size() > 64 * 1024) break;
        }
        if (current == -1 && out.size() == 0) return null;
        return new String(out.toByteArray(), StandardCharsets.ISO_8859_1);
    }

    /** 给单元测试用：直接拿一份快照跑，不依赖 Android。 */
    public static Snapshot snapshot(final String channels, final int port, final String key) {
        return snapshot(channels, port, key, false);
    }

    public static Snapshot snapshot(final String channels, final int port, final String key,
                                    final boolean bindLan) {
        return new Snapshot() {
            @Override public String channelsConfig() { return channels; }
            @Override public int port() { return port; }
            @Override public String localKey() { return key; }
            @Override public boolean bindLan() { return bindLan; }
        };
    }

}
