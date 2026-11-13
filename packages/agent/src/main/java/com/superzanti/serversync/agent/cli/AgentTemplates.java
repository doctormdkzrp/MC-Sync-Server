package com.superzanti.serversync.agent.cli;

import com.superzanti.serversync.agent.AgentConfig;
import com.superzanti.serversync.agent.AgentVersion;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;

/**
 * {@code init} 生成的配置模板（对应 docs/API-V2.md §4.2）。
 *
 * <p>默认值偏向 GTNH（整合包标识 GTNH，加载器 Forge 即契约 §4.2 那份忽略清单），
 * 因为 GTNH 是第一个支持的整合包。其它整合包用 {@code --pack} / {@code --loader} 覆盖，
 * 或直接手改 JSON——这不是「只有 GTNH 能用」，是「GTNH 开箱即用」。</p>
 *
 * <p>写文件用「临时文件 + 原子移动」，避免半截 JSON 留在盘上（玩家看到坏配置只会删掉重来）。</p>
 */
public final class AgentTemplates {

    private AgentTemplates() {
    }

    /** init 的入参，缺省值都在这里定。 */
    public static final class InitOptions {
        public String serverUrl = "";
        public String instancePath = "";
        public String submitToken = "";
        public String profile = "default";
        public String pack = "GTNH";
        public int maxSeconds = 300;
        public int downloadThreads = 4;
        public String stateFile = "state.json";
        public String logFile = "agent.log";
        /** 决定默认忽略 / 保留清单；默认 Forge（契约 §4.2 那份清单）。 */
        public Loader loader = Loader.FORGE;

        public static InitOptions from(CliArgs args) {
            InitOptions options = new InitOptions();
            if (args == null) {
                return options;
            }
            if (args.serverUrl != null) {
                options.serverUrl = args.serverUrl;
            }
            if (args.instancePath != null) {
                options.instancePath = args.instancePath;
            }
            if (args.submitToken != null) {
                options.submitToken = args.submitToken;
            }
            if (args.profile != null) {
                options.profile = args.profile;
            }
            if (args.pack != null && !args.pack.isEmpty()) {
                options.pack = args.pack;
            }
            if (args.maxSeconds != null) {
                options.maxSeconds = args.maxSeconds;
            }
            Loader loader = Loader.parse(args.loader);
            if (loader != null) {
                options.loader = loader;
            }
            return options;
        }
    }

    /** 生成 JSON 文本（字段顺序固定，方便人读和 diff）。 */
    public static String toJson(InitOptions options) {
        InitOptions o = options == null ? new InitOptions() : options;
        String newline = "\n";
        StringBuilder out = new StringBuilder();
        out.append("{").append(newline);
        out.append("  \"$schema\": \"gtnh-sync-agent/").append(AgentVersion.VERSION).append("\",").append(newline);
        field(out, "serverUrl", o.serverUrl, true);
        field(out, "instancePath", o.instancePath, true);
        field(out, "submitToken", o.submitToken, true);
        field(out, "profile", o.profile, true);
        field(out, "pack", o.pack, true);
        number(out, "maxSeconds", o.maxSeconds, true);
        number(out, "downloadThreads", o.downloadThreads, true);
        field(out, "stateFile", o.stateFile, true);
        field(out, "logFile", o.logFile, true);
        array(out, "ignoreGlobs", o.loader.defaultIgnoreGlobs(), true);
        array(out, "keepGlobs", o.loader.defaultKeepGlobs(), false);
        out.append("}").append(newline);
        return out.toString();
    }

    private static void field(StringBuilder out, String name, String value, boolean more) {
        out.append("  \"").append(name).append("\": \"").append(escape(value)).append("\"");
        out.append(more ? "," : "").append("\n");
    }

    private static void number(StringBuilder out, String name, int value, boolean more) {
        out.append("  \"").append(name).append("\": ").append(value);
        out.append(more ? "," : "").append("\n");
    }

    private static void array(StringBuilder out, String name, java.util.List<String> values, boolean more) {
        out.append("  \"").append(name).append("\": [");
        for (int i = 0; i < values.size(); i++) {
            if (i > 0) {
                out.append(", ");
            }
            out.append("\"").append(escape(values.get(i))).append("\"");
        }
        out.append("]");
        out.append(more ? "," : "").append("\n");
    }

    /** JSON 字符串转义。路径里的反斜杠必须转义，否则生成的配置直接解析失败。 */
    static String escape(String value) {
        if (value == null) {
            return "";
        }
        StringBuilder out = new StringBuilder(value.length() + 8);
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '\\':
                    out.append("\\\\");
                    break;
                case '"':
                    out.append("\\\"");
                    break;
                case '\n':
                    out.append("\\n");
                    break;
                case '\r':
                    out.append("\\r");
                    break;
                case '\t':
                    out.append("\\t");
                    break;
                default:
                    if (c < 0x20) {
                        out.append(String.format("\\u%04x", (int) c));
                    } else {
                        out.append(c);
                    }
                    break;
            }
        }
        return out.toString();
    }

    /** 解析实例目录：相对路径按 cwd 展开，方便在启动器工作目录里直接跑。 */
    public static Path resolveOutput(Path configPath) {
        return configPath == null ? null : configPath.toAbsolutePath().normalize();
    }

    /**
     * 写配置文件。已存在且未 {@code --force} 时返回 false，不覆盖玩家手改过的内容。
     */
    public static boolean write(Path target, String json, boolean force) throws Exception {
        if (target == null) {
            throw new IllegalArgumentException("config path is required");
        }
        Path absolute = target.toAbsolutePath().normalize();
        Path parent = absolute.getParent();
        if (parent != null) {
            Files.createDirectories(parent);
        }
        if (Files.exists(absolute) && !force) {
            return false;
        }
        Path temp = absolute.resolveSibling(absolute.getFileName().toString() + ".tmp");
        Files.write(temp, json.getBytes(StandardCharsets.UTF_8));
        try {
            Files.move(temp, absolute, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (Exception atomicFailed) {
            Files.move(temp, absolute, StandardCopyOption.REPLACE_EXISTING);
        }
        return true;
    }

    /** init 之后回读一次自检：写坏了要当场发现，而不是等玩家启动游戏才发现。 */
    public static boolean verify(Path target) {
        try {
            AgentConfig config = AgentConfig.load(target);
            return config != null && config.serverUrl != null && !config.serverUrl.isEmpty();
        } catch (Throwable t) {
            return false;
        }
    }
}
