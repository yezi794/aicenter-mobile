package dev.aicenter.mobile.gateway;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * 一家上游渠道：地址 + Key + 它有哪些模型。
 *
 * 纯 Java，不碰任何 Android API —— 这样单元测试能在电脑 JVM 上直接跑起来。
 */
public final class Channel {
    public final String id;
    public final String name;
    public final String baseUrl;
    public final String apiKey;
    public final List<String> models;
    public final boolean enabled;
    public final String category;

    public Channel(String id, String name, String baseUrl, String apiKey, List<String> models, boolean enabled, String category) {
        this.id = id;
        this.name = name;
        this.baseUrl = trimSlash(baseUrl);
        this.apiKey = apiKey == null ? "" : apiKey.trim();
        this.models = models == null ? Collections.<String>emptyList() : models;
        this.enabled = enabled;
        this.category = category == null ? "" : category;
    }

    private static String trimSlash(String value) {
        String out = value == null ? "" : value.trim();
        while (out.endsWith("/")) out = out.substring(0, out.length() - 1);
        return out;
    }

    /** 免 Key 的渠道（比如直接公开的免费端点），或者已经填了 Key 的。 */
    public boolean ready() {
        return enabled && !baseUrl.isEmpty();
    }

    public boolean usable() {
        return ready() && (!requiresKey() || !apiKey.isEmpty());
    }

    public boolean requiresKey() {
        return !"nokey".equalsIgnoreCase(category);
    }

    public String url(String path) {
        return baseUrl + path;
    }

    /**
     * 配置行格式（Tab 分隔，UI 每次变化都整串推过来）：
     * id \t name \t enabled(0/1) \t baseUrl \t apiKey \t model1,model2 \t category
     */
    public static List<Channel> parseAll(String config) {
        List<Channel> out = new ArrayList<>();
        if (config == null) return out;
        for (String rawLine : config.split("\n")) {
            String line = rawLine.trim();
            if (line.isEmpty() || line.startsWith("#")) continue;
            String[] parts = line.split("\t", -1);
            if (parts.length < 4) continue;
            List<String> models = new ArrayList<>();
            if (parts.length > 5) {
                for (String model : parts[5].split(",")) {
                    String trimmed = model.trim();
                    if (!trimmed.isEmpty()) models.add(trimmed);
                }
            }
            out.add(new Channel(
                    parts[0].trim(),
                    parts.length > 1 ? parts[1].trim() : parts[0].trim(),
                    parts.length > 3 ? parts[3].trim() : "",
                    parts.length > 4 ? parts[4].trim() : "",
                    models,
                    parts.length > 2 && "1".equals(parts[2].trim()),
                    parts.length > 6 ? parts[6].trim() : ""));
        }
        return out;
    }
}
