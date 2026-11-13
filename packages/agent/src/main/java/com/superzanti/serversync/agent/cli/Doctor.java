package com.superzanti.serversync.agent.cli;

import com.eclipsesource.json.Json;
import com.eclipsesource.json.JsonObject;
import com.eclipsesource.json.JsonValue;
import com.superzanti.serversync.agent.AgentConfig;
import com.superzanti.serversync.agent.AgentLog;
import com.superzanti.serversync.agent.AgentVersion;
import com.superzanti.serversync.agent.Manifest;
import com.superzanti.serversync.agent.SyncHttp;
import com.superzanti.serversync.agent.SyncResult;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

/**
 * {@code doctor}：只读自检，不改任何文件、不删不下载。
 *
 * <p>玩家报「同步不工作」时，最先要区分三类原因：配置写错、服务端连不上、本地没权限。
 * 让人一条条手工验证太费劲，这里一次性跑完并给结论，退出码跟 {@code sync} 保持一致口径。</p>
 */
public final class Doctor {

    private Doctor() {
    }

    /** 一条检查结果。 */
    public static final class Check {
        public final String name;
        public final boolean ok;
        public final String detail;

        Check(String name, boolean ok, String detail) {
            this.name = name;
            this.ok = ok;
            this.detail = detail;
        }
    }

    /** 汇总结果。 */
    public static final class Report {
        public final List<Check> checks = new ArrayList<>();
        public Path configPath;
        public String serverUrl = "";
        public String profile = "";
        public String instancePath = "";
        public boolean serverReached;
        public boolean configLoaded;

        void add(String name, boolean ok, String detail) {
            checks.add(new Check(name, ok, detail));
        }

        public boolean allOk() {
            for (Check check : checks) {
                if (!check.ok) {
                    return false;
                }
            }
            return true;
        }

        /** 退出码：配置读不到算 2，服务端连不上算 3，其余失败按「有失败项」算 1。 */
        public int exitCode() {
            if (!configLoaded) {
                return SyncResult.CONFIG_ERROR;
            }
            if (!serverReached) {
                return SyncResult.SERVER_UNREACHABLE;
            }
            return allOk() ? SyncResult.OK : SyncResult.FAILURES;
        }
    }

    /**
     * 跑完整自检。
     *
     * @param configPath 配置文件路径
     * @param log        日志；可为 null（doctor 不该因为写不了日志而失败）
     */
    public static Report run(Path configPath, AgentLog log) {
        Report report = new Report();
        report.configPath = configPath;

        // 1) 配置文件本身
        if (configPath == null || !Files.isRegularFile(configPath)) {
            report.add("config", false, "配置文件不存在：" + configPath);
            return report;
        }
        AgentConfig config = AgentConfig.load(configPath);
        if (config == null) {
            report.add("config", false, "配置文件无法解析（JSON 语法错误或不是对象）：" + configPath);
            return report;
        }
        report.configLoaded = true;
        report.add("config", true, "已读取 " + configPath);

        // 2) serverUrl
        report.serverUrl = config.serverUrl == null ? "" : config.serverUrl;
        boolean urlOk = report.serverUrl.startsWith("http://") || report.serverUrl.startsWith("https://");
        report.add("serverUrl", urlOk,
            urlOk ? report.serverUrl : "serverUrl 缺失或不以 http(s):// 开头：" + report.serverUrl);

        // 3) 实例目录
        report.instancePath = config.instancePath == null ? "" : config.instancePath;
        Path instance = null;
        try {
            if (!report.instancePath.isEmpty()) {
                instance = AgentConfig.resolveRelative(configPath.toAbsolutePath().getParent(),
                    report.instancePath);
            }
        } catch (Throwable ignored) {
            instance = null;
        }
        boolean instanceOk = instance != null && Files.isDirectory(instance);
        report.add("instance", instanceOk,
            instanceOk ? instance.toString() : "实例目录不存在：" + report.instancePath);

        // 4) 本地可写性（只看一眼，不落测试文件：doctor 承诺不改盘）
        boolean writable = instanceOk && Files.isWritable(instance);
        report.add("permissions", writable,
            !instanceOk ? "跳过（实例目录不可用）"
                : (writable ? "实例目录可写" : "实例目录不可写：" + instance));

        // 5) 服务端连通性：manifest 是最关键的一条
        if (urlOk) {
            SyncHttp http = new SyncHttp(config, log);
            String profile = config.defaultProfile == null || config.defaultProfile.isEmpty()
                ? "default" : config.defaultProfile;
            report.profile = profile;
            Manifest manifest = http.fetchManifest(profile);
            report.serverReached = manifest != null;
            report.add("manifest", manifest != null,
                manifest == null ? "拉取 /manifest 失败（服务端不可达或返回非 JSON）"
                    : "manifest version=" + manifest.version
                        + " protocol=" + manifest.protocol
                        + " dirs=" + manifest.dirs.size()
                        + " files=" + manifest.files.size());
            if (manifest != null) {
                report.add("dirs", !manifest.dirs.isEmpty(),
                    manifest.dirs.isEmpty() ? "manifest 里一条目录规则都没有" : manifest.dirs.size() + " 条规则");
            }

            // 6) 服务端认的 agent 版本（用于提示升级，不阻断）
            String versionBody = http.fetchAgentVersion();
            if (versionBody == null) {
                report.add("agentVersion", false, "无法读取 /api/agent/version（老服务端可能没有这个接口）");
            } else {
                String remote = readStringField(versionBody, "version");
                boolean match = remote == null || remote.isEmpty() || remote.equals(AgentVersion.VERSION);
                report.add("agentVersion", match,
                    match ? "本地 " + AgentVersion.VERSION + " 与服务端一致"
                        : "本地 " + AgentVersion.VERSION + "，服务端 " + remote + "（建议更新 agent）");
            }
        } else {
            report.add("manifest", false, "跳过（serverUrl 无效）");
        }

        // 7) 令牌：只报有没有，不回显内容
        boolean tokenPresent = config.submitToken != null && !config.submitToken.isEmpty();
        report.add("submitToken", tokenPresent,
            tokenPresent ? "已配置（" + config.submitToken.length() + " 字符）" : "未配置：退出时提交更改会失败");
        return report;
    }

    /** 从 JSON 里抠一个字符串字段；解析失败返回 null（doctor 不因响应格式怪异而崩）。 */
    static String readStringField(String json, String name) {
        try {
            JsonValue root = Json.parse(json);
            if (root == null || !root.isObject()) {
                return null;
            }
            JsonObject object = root.asObject();
            JsonValue value = object.get(name);
            return value != null && value.isString() ? value.asString() : null;
        } catch (Throwable t) {
            return null;
        }
    }
}
