package com.superzanti.serversync.agent.cli;

import java.util.ArrayList;
import java.util.List;

/**
 * 命令行解析（纯逻辑，不碰文件、不联网，便于单测）。
 *
 * <p>命令行约定：
 * {@code java -jar gtnh-sync-agent.jar <命令> [选项]}，
 * 命令 {@code sync|init|doctor|version}，公共选项 {@code --config}、{@code --dry-run}、{@code --json}。</p>
 *
 * <p>解析绝不抛异常：参数写错要变成一份可读的错误清单（{@link #errors}），
 * 让 CLI 以退出码 2 结束并打印用法，而不是甩一段栈给玩家看。</p>
 */
public final class CliArgs {

    /** 子命令。 */
    public enum Command {
        SYNC, INIT, DOCTOR, VERSION, HELP;

        public static Command parse(String token) {
            if (token == null) {
                return null;
            }
            switch (token.toLowerCase(java.util.Locale.ROOT)) {
                case "sync":
                    return SYNC;
                case "init":
                    return INIT;
                case "doctor":
                    return DOCTOR;
                case "version":
                case "--version":
                case "-v":
                    return VERSION;
                case "help":
                case "--help":
                case "-h":
                    return HELP;
                default:
                    return null;
            }
        }
    }

    public Command command = Command.HELP;
    /** {@code --config}：配置文件路径；null 表示用默认值。 */
    public String configPath;
    /** {@code --dry-run}：只预览不动盘；null 表示沿用配置文件里的 dryRun。 */
    public Boolean dryRun;
    /** {@code --json}：输出机器可读 JSON（给启动器/脚本抓）。 */
    public boolean json;
    /** {@code --max-seconds}：覆盖配置里的 maxSeconds（prelaunch 用 180）。 */
    public Integer maxSeconds;
    /** {@code --log-file}：本次同步日志的落地路径；null 表示用实例目录下的默认位置。 */
    public String logFile;
    /** {@code --summary-file}：摘要文件路径；null 表示用实例目录下的默认位置。 */
    public String summaryFile;
    /** {@code --no-gui}：不要弹窗，失败原因只写 stderr（给脚本与无人值守用）。 */
    public boolean noGui;
    /** {@code --upload-pending}：sync 里先上传上次会话改过的乙类文件，再下载（WO-10）。 */
    public boolean uploadPending;
    /** {@code --upload-only}：退出游戏后只上传上次会话改过的乙类文件，不做完整同步（WO-16）。 */
    public boolean uploadOnly;
    /** init 专用：直接给值，不给就交互/用默认。 */
    public String serverUrl;
    public String instancePath;
    public String submitToken;
    public String profile;
    /** init 专用：整合包标识，默认 GTNH。 */
    public String pack;
    /** init 专用：模组加载器（forge / fabric / neoforge / vanilla），决定默认忽略清单。 */
    public String loader;
    /** init 专用：已存在的配置文件是否覆盖。 */
    public boolean force;
    /** 解析过程中的错误（一条一条给用户看）。 */
    public final List<String> errors = new ArrayList<>();
    /** 是否显式要了 {@code --help}（用来区分「主动问用法」和「参数写错」）。 */
    public boolean helpRequested;

    private CliArgs() {
    }

    /**
     * 解析 argv。首个别名不是已知命令时按「参数错误」处理（而不是默默当成 sync），
     * 免得玩家敲错一个字母就触发一次真实同步。
     */
    public static CliArgs parse(String[] argv) {
        CliArgs out = new CliArgs();
        if (argv == null || argv.length == 0) {
            out.command = Command.HELP;
            return out;
        }
        int index = 0;
        Command command = Command.parse(argv[0]);
        if (command != null) {
            out.command = command;
            index = 1;
        } else if (argv[0].startsWith("-")) {
            // 没有子命令但给了选项：当作「缺命令」，打印用法。
            out.command = Command.HELP;
            out.errors.add("缺少子命令，可用：sync / init / doctor / version");
        } else {
            out.command = Command.HELP;
            out.errors.add("未知子命令：" + argv[0] + "（可用：sync / init / doctor / version）");
            return out;
        }

        for (; index < argv.length; index++) {
            String token = argv[index];
            if (token == null || token.isEmpty()) {
                continue;
            }
            if (!token.startsWith("-")) {
                out.errors.add("多余的参数：" + token);
                continue;
            }
            String name = token;
            String inlineValue = null;
            int eq = token.indexOf('=');
            if (eq > 0) {
                name = token.substring(0, eq);
                inlineValue = token.substring(eq + 1);
            }
            switch (name) {
                case "--config":
                case "-c":
                    out.configPath = valueOf(argv, index, inlineValue, name, out);
                    if (inlineValue == null) {
                        index++;
                    }
                    break;
                case "--dry-run":
                    out.dryRun = inlineValue == null ? Boolean.TRUE : parseBoolean(inlineValue, name, out);
                    break;
                case "--json":
                    out.json = inlineValue == null || parseBoolean(inlineValue, name, out);
                    break;
                case "--max-seconds":
                    out.maxSeconds = parseInt(valueOf(argv, index, inlineValue, name, out), name, out);
                    if (inlineValue == null) {
                        index++;
                    }
                    break;
                case "--log-file":
                    out.logFile = valueOf(argv, index, inlineValue, name, out);
                    if (inlineValue == null) {
                        index++;
                    }
                    break;
                case "--summary-file":
                    out.summaryFile = valueOf(argv, index, inlineValue, name, out);
                    if (inlineValue == null) {
                        index++;
                    }
                    break;
                case "--no-gui":
                    out.noGui = inlineValue == null || parseBoolean(inlineValue, name, out);
                    break;
                case "--upload-pending":
                    out.uploadPending = inlineValue == null || parseBoolean(inlineValue, name, out);
                    break;
                case "--upload-only":
                    out.uploadOnly = inlineValue == null || parseBoolean(inlineValue, name, out);
                    break;
                case "--server-url":
                    out.serverUrl = valueOf(argv, index, inlineValue, name, out);
                    if (inlineValue == null) {
                        index++;
                    }
                    break;
                case "--instance":
                case "--instance-path":
                    out.instancePath = valueOf(argv, index, inlineValue, name, out);
                    if (inlineValue == null) {
                        index++;
                    }
                    break;
                case "--token":
                case "--submit-token":
                    out.submitToken = valueOf(argv, index, inlineValue, name, out);
                    if (inlineValue == null) {
                        index++;
                    }
                    break;
                case "--profile":
                    out.profile = valueOf(argv, index, inlineValue, name, out);
                    if (inlineValue == null) {
                        index++;
                    }
                    break;
                case "--pack":
                    out.pack = valueOf(argv, index, inlineValue, name, out);
                    if (inlineValue == null) {
                        index++;
                    }
                    break;
                case "--loader":
                    out.loader = valueOf(argv, index, inlineValue, name, out);
                    if (inlineValue == null) {
                        index++;
                    }
                    if (out.loader != null && Loader.parse(out.loader) == null) {
                        out.errors.add("未知加载器：" + out.loader + "（可用：forge / fabric / neoforge / vanilla）");
                    }
                    break;
                case "--force":
                    out.force = inlineValue == null || parseBoolean(inlineValue, name, out);
                    break;
                case "--help":
                case "-h":
                    out.command = Command.HELP;
                    out.helpRequested = true;
                    break;
                default:
                    out.errors.add("未知选项：" + name);
                    break;
            }
        }
        // 只有「明确要 help」才把已有错误吞掉：问用法是正常请求，
        // 而「只给选项不给命令」必须把缺命令报出来，否则 CLI 会默默打印用法然后成功退出。
        if (out.helpRequested) {
            out.errors.clear();
        }
        return out;
    }

    private static String valueOf(String[] argv, int index, String inlineValue, String name, CliArgs out) {
        if (inlineValue != null) {
            return inlineValue;
        }
        if (index + 1 >= argv.length) {
            out.errors.add("选项 " + name + " 缺少取值");
            return null;
        }
        return argv[index + 1];
    }

    private static boolean parseBoolean(String text, String name, CliArgs out) {
        String value = text == null ? "" : text.trim().toLowerCase(java.util.Locale.ROOT);
        if (value.isEmpty() || "true".equals(value) || "yes".equals(value) || "1".equals(value)) {
            return true;
        }
        if ("false".equals(value) || "no".equals(value) || "0".equals(value)) {
            return false;
        }
        out.errors.add("选项 " + name + " 的取值不是布尔：" + text);
        return true;
    }

    private static Integer parseInt(String text, String name, CliArgs out) {
        if (text == null || text.trim().isEmpty()) {
            out.errors.add("选项 " + name + " 缺少取值");
            return null;
        }
        try {
            int value = Integer.parseInt(text.trim());
            if (value <= 0) {
                out.errors.add("选项 " + name + " 必须为正整数：" + text);
                return null;
            }
            return value;
        } catch (Throwable t) {
            out.errors.add("选项 " + name + " 不是整数：" + text);
            return null;
        }
    }

    public boolean hasErrors() {
        return !errors.isEmpty();
    }

    /** 用法文本（中英混排，给玩家直接看）。 */
    public static String usage() {
        return String.join(System.lineSeparator(),
            "GTNH ServerSync agent " + com.superzanti.serversync.agent.AgentVersion.VERSION,
            "",
            "用法: java -jar gtnh-sync-agent.jar <命令> [选项]",
            "",
            "命令:",
            "  sync     执行一次同步后退出（给 Prism/MultiMC 启动前调用）",
            "  init     生成 agent 配置（不交互也能用）",
            "  doctor   只做自检：配置 / 连通性 / 权限，不改任何文件",
            "  version  打印版本号",
            "",
            "通用选项:",
            "  --config <路径>      配置文件，默认 ./agent-config.json",
            "  --dry-run            只预览，不落盘",
            "  --json               输出机器可读 JSON",
            "",
            "sync 追加选项:",
            "  --instance <目录>    实例目录（.minecraft），默认取配置文件里的 instancePath",
            "  --max-seconds <秒>   本次同步的时间上限，prelaunch 脚本传 180",
            "  --log-file <路径>    本次日志，默认 <实例>/.mcsync/logs/sync-<时间戳>.log",
            "  --summary-file <路径> 摘要文件，默认 <实例>/.mcsync/last-sync.txt",
            "  --no-gui             失败时不弹窗，原因只写 stderr",
            "  --upload-pending     先把上次会话改过的个人数据上传，再下载",
            "  --upload-only        退出后只上传个人数据，不下载（PostExitCommand 用）",
            "",
            "init 追加选项:",
            "  --server-url <url>   --instance <实例目录>   --token <token>",
            "  --profile <档案>     --pack <整合包>         --force",
            "  --loader <加载器>    forge / fabric / neoforge / vanilla（默认 forge）",
            "",
            "退出码: 0 成功 / 1 有失败项 / 2 配置或参数错误 / 3 服务端不可达",
            "        sync 专用: 3 有 mod 删不掉 / 4 连不上服务端 / 5 下载或校验失败 / 6 服务端版本落后");
    }
}
