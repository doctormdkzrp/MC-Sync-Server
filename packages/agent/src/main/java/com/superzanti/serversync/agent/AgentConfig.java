package com.superzanti.serversync.agent;

import com.eclipsesource.json.Json;
import com.eclipsesource.json.JsonArray;
import com.eclipsesource.json.JsonObject;
import com.eclipsesource.json.JsonValue;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Machine private configuration, read from the JSON file handed to the agent.
 * All fields have safe defaults; a missing or wrongly typed field never throws.
 */
public class AgentConfig {
    /** 配置里未指定 stateFile 时用的名字；相对路径按<b>实例目录</b>解析（不再按 jar 目录）。 */
    public static final String DEFAULT_STATE_FILE = "state.json";
    /** 配置里未指定 logFile 时用的名字；相对路径按 jar 目录解析。 */
    public static final String DEFAULT_LOG_FILE = "gtnh-sync-agent.log";

    public String serverUrl = "";
    public String instancePath = "";
    public String submitToken = "";
    public int maxSeconds = 300;
    public int connectTimeoutSeconds = 3;
    public int readTimeoutSeconds = 60;
    public int downloadThreads = 4;
    public boolean fullCheck = false;
    public boolean dryRun = false;
    /**
     * WO-10：sync 里先把「上次会话改过的乙类文件」上传，再开始下载。
     * 目前只由命令行 {@code --upload-pending} 打开；配置文件和 premain 路径不受影响。
     */
    public boolean uploadPending = false;
    /**
     * WO-16：退出游戏后只上传本次会话改过的乙类文件，不下载、不删除、不合并。
     * 只由命令行 {@code --upload-only} 打开；配置文件和 premain 路径不受影响。
     */
    public boolean uploadOnly = false;
    public String logFile = DEFAULT_LOG_FILE;
    public String stateFile = DEFAULT_STATE_FILE;
    public List<String> ignoreGlobs = new ArrayList<>();
    public List<String> keepGlobs = new ArrayList<>();
    public Map<String, String> worldFolderMap = new LinkedHashMap<>();
    public Map<String, String> accounts = new LinkedHashMap<>();
    public String defaultProfile = "default";
    public String prismAccountsFile = "";
    public int usernameWaitSeconds = 15;
    /** 整合包标识（默认 GTNH），随请求上报，服务端可据此区分包。 */
    public String packName = "GTNH";

    /** 是否在 premain 里阻塞着先把 mods 目录对齐（false = 0.4.x 的纯后台行为）。 */
    public boolean modsBlocking = true;
    /** mods 阻塞阶段的时长上限（秒）；0 表示不阻塞，等价于 {@link #modsBlocking}=false。 */
    public int modsBlockingSeconds = 300;
    /**
     * mods 阻塞阶段删除失败时是否拦下启动。
     *
     * <p>删不掉的 mod jar（被游戏、启动器或杀软占着）意味着本地版本与服务端不一致：
     * 带着旧 jar 进游戏，轻则连不上服，重则因为 mod 版本不匹配直接崩在加载阶段。
     * 所以默认 {@code true} = 宁可拦下启动并说清原因，也不要让玩家带着坏档进游戏。
     * 设成 {@code false} 回到文档原行为：只 WARN、排队到下次启动、照常进游戏。</p>
     */
    public boolean modsBlockingFailClosed = true;

    /**
     * Load a config file. Returns null when the file is missing or unreadable.
     * Individual bad fields fall back to defaults rather than failing the load.
     *
     * <p>读进来先剥 UTF-8 BOM：Windows 上用记事本、PowerShell 5 的
     * {@code Out-File -Encoding utf8} 写出来的 JSON 常带 BOM，
     * {@code Json.parse} 会把它当非法字符直接失败，整份配置就白配了。</p>
     */
    public static AgentConfig load(Path file) {
        if (file == null || !Files.isRegularFile(file)) {
            return null;
        }
        try {
            byte[] raw = Files.readAllBytes(file);
            String text = stripBom(new String(raw, StandardCharsets.UTF_8));
            if (text.trim().isEmpty()) {
                return null;
            }
            JsonValue rootValue = Json.parse(text);
            if (rootValue == null || !rootValue.isObject()) {
                return null;
            }
            JsonObject root = rootValue.asObject();
            AgentConfig config = new AgentConfig();
            config.serverUrl = getString(root, "serverUrl", config.serverUrl);
            config.instancePath = getString(root, "instancePath", config.instancePath);
            config.submitToken = getString(root, "submitToken", config.submitToken);
            config.maxSeconds = getInt(root, "maxSeconds", config.maxSeconds);
            config.connectTimeoutSeconds = getInt(root, "connectTimeoutSeconds", config.connectTimeoutSeconds);
            config.readTimeoutSeconds = getInt(root, "readTimeoutSeconds", config.readTimeoutSeconds);
            config.downloadThreads = getInt(root, "downloadThreads", config.downloadThreads);
            config.fullCheck = getBoolean(root, "fullCheck", config.fullCheck);
            config.dryRun = getBoolean(root, "dryRun", config.dryRun);
            config.logFile = getString(root, "logFile", config.logFile);
            config.stateFile = getString(root, "stateFile", config.stateFile);
            config.ignoreGlobs = getStringList(root, "ignoreGlobs");
            config.keepGlobs = getStringList(root, "keepGlobs");
            config.worldFolderMap = getStringMap(root, "worldFolderMap");
            config.accounts = getStringMap(root, "accounts");
            // 档案名字段历史上叫过 profile，后来统一成 defaultProfile。
            // 两个都认，免得上一个版本生成的配置（或者手写的）里的档案名被静默忽略。
            config.defaultProfile = getString(root, "defaultProfile",
                getString(root, "profile", config.defaultProfile));
            config.prismAccountsFile = getString(root, "prismAccountsFile", config.prismAccountsFile);
            config.usernameWaitSeconds = getInt(root, "usernameWaitSeconds", config.usernameWaitSeconds);
            config.packName = getString(root, "pack",
                getString(root, "packName", config.packName));
            config.modsBlocking = getBoolean(root, "modsBlocking", config.modsBlocking);
            config.modsBlockingSeconds = getInt(root, "modsBlockingSeconds", config.modsBlockingSeconds);
            config.modsBlockingFailClosed = getBoolean(root, "modsBlockingFailClosed",
                config.modsBlockingFailClosed);
            return config;
        } catch (Throwable t) {
            return null;
        }
    }

    /** 去掉开头的 UTF-8 BOM（解码后是 \uFEFF）。 */
    static String stripBom(String text) {
        if (text == null || text.isEmpty()) {
            return text;
        }
        if (text.charAt(0) == '\uFEFF') {
            return text.substring(1);
        }
        return text;
    }

    /**
     * Resolve a possibly relative path against the directory that holds the agent jar.
     */
    public static Path resolveRelative(Path baseDir, String value) {
        if (value == null || value.isEmpty()) {
            return null;
        }
        Path path = Paths.get(value);
        if (path.isAbsolute()) {
            return path.normalize();
        }
        if (baseDir == null) {
            return path.toAbsolutePath().normalize();
        }
        return baseDir.resolve(value).normalize();
    }

    private static String getString(JsonObject root, String name, String fallback) {
        JsonValue value = root.get(name);
        if (value == null || value.isNull() || !value.isString()) {
            return fallback;
        }
        return value.asString();
    }

    private static int getInt(JsonObject root, String name, int fallback) {
        JsonValue value = root.get(name);
        if (value == null || value.isNull() || !value.isNumber()) {
            return fallback;
        }
        try {
            return value.asInt();
        } catch (Throwable t) {
            return fallback;
        }
    }

    private static boolean getBoolean(JsonObject root, String name, boolean fallback) {
        JsonValue value = root.get(name);
        if (value == null || value.isNull() || !value.isBoolean()) {
            return fallback;
        }
        return value.asBoolean();
    }

    private static List<String> getStringList(JsonObject root, String name) {
        List<String> out = new ArrayList<>();
        JsonValue value = root.get(name);
        if (value == null || value.isNull() || !value.isArray()) {
            return out;
        }
        JsonArray array = value.asArray();
        for (JsonValue entry : array.values()) {
            if (entry.isString()) {
                out.add(entry.asString());
            }
        }
        return out;
    }

    private static Map<String, String> getStringMap(JsonObject root, String name) {
        Map<String, String> out = new LinkedHashMap<>();
        JsonValue value = root.get(name);
        if (value == null || value.isNull() || !value.isObject()) {
            return out;
        }
        JsonObject object = value.asObject();
        for (String memberName : object.names()) {
            JsonValue memberValue = object.get(memberName);
            if (memberValue != null && memberValue.isString()) {
                out.put(memberName, memberValue.asString());
            }
        }
        return out;
    }
}
