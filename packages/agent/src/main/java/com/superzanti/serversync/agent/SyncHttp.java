package com.superzanti.serversync.agent;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

/**
 * Minimal HTTP wrapper built on java.net.HttpURLConnection.
 *
 * We intentionally avoid java.net.http.HttpClient: the agent runs under GTNH's
 * RetroFuturaBootstrap system class loader (RfbSystemClassLoader) and whether
 * that loader can reliably resolve the HttpClient provider is not something we
 * want to gamble on.
 */
public class SyncHttp {
    /** docs/API-V2.md §2.3 约定的 agent 上报头。 */
    static final String HEADER_VERSION = "x-agent-version";
    static final String HEADER_MACHINE = "x-agent-machine";
    static final String HEADER_PLATFORM = "x-agent-platform";
    static final String HEADER_PACK = "x-agent-pack";

    private final AgentConfig config;
    private final AgentLog log;
    private volatile String lastResponseBody = "";

    public SyncHttp(AgentConfig config, AgentLog log) {
        this.config = config;
        // 传 null 表示「不要日志」（doctor 与单测会这样用）。这里的兜底是空实现，
        // 否则每处 log.warn 都要判空，漏一处就是一次 NPE——而 NPE 在 fail-open 路径上
        // 会被最外层 catch 吞掉，症状就变成「同步莫名其妙什么都没做」。
        this.log = log == null ? new AgentLog(null) : log;
    }

    /**
     * 给所有请求挂上「谁、什么版本、什么平台」——管理台靠这个认机器和判断旧版。
     * 大小写不敏感：HttpURLConnection 内部会规范化，服务端读小写即可。
     */
    private void applyAgentHeaders(HttpURLConnection connection) {
        if (connection == null) {
            return;
        }
        try {
            connection.setRequestProperty(HEADER_VERSION, AgentVersion.VERSION);
            connection.setRequestProperty(HEADER_MACHINE, machineName());
            connection.setRequestProperty(HEADER_PLATFORM, platformName());
            String pack = config == null ? null : config.packName;
            if (pack != null && !pack.isEmpty()) {
                connection.setRequestProperty(HEADER_PACK, pack);
            }
        } catch (Throwable ignored) {
            // 头写不进去也不该让请求失败。
        }
    }

    static String platformName() {
        String os = System.getProperty("os.name", "unknown");
        String arch = System.getProperty("os.arch", "unknown");
        return (os + "-" + arch).replace(' ', '_');
    }

    public Manifest fetchManifest() {
        return fetchManifest(null);
    }

    /**
     * Fetch /manifest for a profile. A null or empty profile omits the query
     * parameter, which keeps older servers working.
     */
    public Manifest fetchManifest(String profile) {
        HttpURLConnection connection = null;
        try {
            String suffix = "manifest";
            if (profile != null && !profile.isEmpty()) {
                suffix = suffix + "?profile=" + URLEncoder.encode(profile, "UTF-8");
            }
            // 顺手把「哪台机器 + 什么版本」报上去，管理台据此看谁还是旧版
            suffix = suffix + (suffix.indexOf('?') >= 0 ? "&" : "?")
                + "machine=" + URLEncoder.encode(machineName(), "UTF-8");
            URL url = new URL(joinUrl(config.serverUrl, suffix));
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(toMillis(config.connectTimeoutSeconds));
            connection.setReadTimeout(toMillis(config.readTimeoutSeconds));
            connection.setRequestProperty("Accept", "application/json");
            applyAgentHeaders(connection);
            int status = connection.getResponseCode();
            if (status != 200) {
                log.warn("manifest request returned HTTP " + status);
                return null;
            }
            String body = readString(connection.getInputStream());
            Manifest manifest = Manifest.parse(body);
            if (manifest != null && manifest.protocol > 2) {
                log.warn("manifest protocol " + manifest.protocol
                    + " is newer than supported (2), continuing best-effort");
            }
            return manifest;
        } catch (Throwable t) {
            log.warn("manifest fetch failed: " + t);
            return null;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    /**
     * GET /api/agent/version（docs/API-V2.md §2.3，无需鉴权）。
     * 返回响应体原文，失败返回 null；给 {@code doctor} 检查「服务端认的 agent 版本」用。
     */
    public String fetchAgentVersion() {
        HttpURLConnection connection = null;
        try {
            URL url = new URL(joinUrl(config.serverUrl, "api/agent/version"));
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(toMillis(config.connectTimeoutSeconds));
            connection.setReadTimeout(toMillis(config.readTimeoutSeconds));
            connection.setRequestProperty("Accept", "application/json");
            applyAgentHeaders(connection);
            int status = connection.getResponseCode();
            if (status != 200) {
                log.warn("agent version endpoint returned HTTP " + status);
                return null;
            }
            return readString(connection.getInputStream());
        } catch (Throwable t) {
            log.warn("agent version fetch failed: " + t);
            return null;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    /**
     * Download /f/<path> into destPart. Returns true only when the response was
     * 200 and the body was fully written.
     *
     * <p>大文件下载必须核对 {@code Content-Length}：网络抖动、代理截断、服务端提前
     * 关连接都会让 {@code read()} 干净地返回 -1，看起来像「下完了」。不核对的话半截
     * jar 会被当成完整文件搬进 mods 目录，游戏直接崩在启动阶段，而 sha256 校验虽然
     * 也会发现——但那时已经白下了一次，且日志里只有一句「hash mismatch」，看不出根因。</p>
     */
    public boolean download(String relativePath, Path destPart) {
        HttpURLConnection connection = null;
        try {
            URL url = new URL(joinUrl(config.serverUrl, "f/" + encodePath(relativePath)));
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(toMillis(config.connectTimeoutSeconds));
            connection.setReadTimeout(toMillis(config.readTimeoutSeconds));
            applyAgentHeaders(connection);
            int status = connection.getResponseCode();
            if (status != 200) {
                log.warn("download returned HTTP " + status + " for " + relativePath);
                return false;
            }
            long expectedLength = contentLength(connection);
            Path parent = destPart.getParent();
            if (parent != null) {
                Files.createDirectories(parent);
            }
            long written = 0L;
            try (InputStream in = connection.getInputStream();
                 OutputStream out = Files.newOutputStream(destPart)) {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = in.read(buffer)) > 0) {
                    out.write(buffer, 0, read);
                    written += read;
                }
            }
            if (expectedLength >= 0L && written != expectedLength) {
                log.warn("truncated download for " + relativePath + ": wrote " + written
                    + " of " + expectedLength + " byte(s)");
                try {
                    Files.deleteIfExists(destPart);
                } catch (Throwable ignored) {
                    // 交给上面的重试去覆盖。
                }
                return false;
            }
            return true;
        } catch (Throwable t) {
            log.warn("download failed for " + relativePath + ": " + t);
            return false;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    /**
     * 取 Content-Length；服务端用了分块传输或没给长度时返回 -1（此时不做长度校验）。
     * 注意 {@code getContentLengthLong()} 在老 JVM 上可用，GTNH 用的是 Java 8+。
     */
    private static long contentLength(HttpURLConnection connection) {
        try {
            long value = connection.getContentLengthLong();
            return value < 0L ? -1L : value;
        } catch (Throwable t) {
            return -1L;
        }
    }

    /** 本机名（报给管理台，认得出是哪台机器）。 */
    private static String machineName() {
        try {
            String host = java.net.InetAddress.getLocalHost().getHostName();
            if (host != null && !host.isEmpty()) {
                return host;
            }
        } catch (Throwable ignored) {
            // 拿不到就换环境变量
        }
        String env = System.getenv("COMPUTERNAME");
        if (env == null || env.isEmpty()) {
            env = System.getenv("HOSTNAME");
        }
        return (env == null || env.isEmpty()) ? "unknown" : env;
    }

    private static String readString(InputStream in) throws Exception {
        try (InputStream stream = in) {
            java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
            byte[] chunk = new byte[8192];
            int read;
            while ((read = stream.read(chunk)) > 0) {
                buffer.write(chunk, 0, read);
            }
            return new String(buffer.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    /**
     * Fetch a repository-relative path from /f/. Returns null on any non-200
     * status or I/O error; nothing here ever throws to the caller.
     */
    public byte[] fetchBytes(String repoRelativePath) {
        HttpURLConnection connection = null;
        try {
            URL url = new URL(joinUrl(config.serverUrl, "f/" + encodePath(repoRelativePath)));
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(toMillis(config.connectTimeoutSeconds));
            connection.setReadTimeout(toMillis(config.readTimeoutSeconds));
            applyAgentHeaders(connection);
            int status = connection.getResponseCode();
            if (status != 200) {
                log.warn("fetch returned HTTP " + status + " for " + repoRelativePath);
                return null;
            }
            try (InputStream in = connection.getInputStream()) {
                return readBytes(in);
            }
        } catch (Throwable t) {
            log.warn("fetch failed for " + repoRelativePath + ": " + t);
            return null;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    /**
     * POST a gzip tar body to /submit?profile=<profile>. Returns the HTTP status
     * code, or -1 on failure. The response body is kept for the exit log.
     */
    public int submit(String profile, byte[] gzipTarBody) {
        HttpURLConnection connection = null;
        lastResponseBody = "";
        try {
            String actualProfile = (profile == null || profile.isEmpty()) ? "default" : profile;
            String query = "?profile=" + URLEncoder.encode(actualProfile, "UTF-8");
            URL url = new URL(joinUrl(config.serverUrl, "submit") + query);
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(toMillis(config.connectTimeoutSeconds));
            connection.setReadTimeout(toMillis(config.readTimeoutSeconds));
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/gzip");
            applyAgentHeaders(connection);
            if (config.submitToken != null && !config.submitToken.isEmpty()) {
                connection.setRequestProperty("X-Sync-Token", config.submitToken);
            }

            byte[] body = gzipTarBody == null ? new byte[0] : gzipTarBody;
            connection.setFixedLengthStreamingMode(body.length);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(body);
            }

            int status = connection.getResponseCode();
            InputStream responseBody = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            if (responseBody != null) {
                try (InputStream in = responseBody) {
                    lastResponseBody = truncate(new String(readBytes(in), StandardCharsets.UTF_8), 512);
                }
            }
            return status;
        } catch (Throwable t) {
            log.warn("submit failed: " + t);
            return -1;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    public String lastResponseBody() {
        return lastResponseBody;
    }

    private static byte[] readBytes(InputStream in) throws Exception {
        try (InputStream stream = in) {
            java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
            byte[] chunk = new byte[8192];
            int read;
            while ((read = stream.read(chunk)) > 0) {
                buffer.write(chunk, 0, read);
            }
            return buffer.toByteArray();
        }
    }

    private static String truncate(String value, int maxChars) {
        if (value == null || value.length() <= maxChars) {
            return value == null ? "" : value;
        }
        return value.substring(0, maxChars);
    }

    static String joinUrl(String base, String suffix) {
        if (base == null) {
            base = "";
        }
        String trimmed = base;
        while (trimmed.endsWith("/")) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        return trimmed + "/" + suffix;
    }

    static String encodePath(String path) {
        if (path == null) {
            return "";
        }
        String[] segments = path.replace('\\', '/').split("/");
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < segments.length; i++) {
            if (i > 0) {
                out.append('/');
            }
            try {
                out.append(URLEncoder.encode(segments[i], "UTF-8").replace("+", "%20"));
            } catch (Throwable t) {
                out.append(segments[i]);
            }
        }
        return out.toString();
    }

    private static int toMillis(int seconds) {
        if (seconds <= 0) {
            return 0;
        }
        long millis = (long) seconds * 1000L;
        return millis > Integer.MAX_VALUE ? Integer.MAX_VALUE : (int) millis;
    }
}
