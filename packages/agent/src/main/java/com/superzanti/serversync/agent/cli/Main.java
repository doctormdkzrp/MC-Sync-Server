package com.superzanti.serversync.agent.cli;

import com.superzanti.serversync.agent.AgentConfig;
import com.superzanti.serversync.agent.AgentLog;
import com.superzanti.serversync.agent.AgentVersion;
import com.superzanti.serversync.agent.SyncAgent;
import com.superzanti.serversync.agent.SyncResult;

import java.io.PrintStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

/**
 * 命令行入口。
 *
 * <p>同一个 jar 两种用法：</p>
 * <ul>
 *   <li>{@code -javaagent:gtnh-sync-agent.jar=配置} —— 主用法，由 {@code SyncAgent.premain} 接管。
 *       挂在游戏 JVM 上：启动前对齐，JVM 退出时由 shutdown hook 上交并集档，
 *       绝不因任何异常挡住游戏启动；</li>
 *   <li>{@code java -jar gtnh-sync-agent.jar sync|init|doctor|version} —— 退路，
 *       给启动器 prelaunch 脚本和人工排查用，可以有非零退出码。
 *       注意 {@code sync} 跑完即退出进程，不注册 shutdown hook，也就不会上交。</li>
 * </ul>
 *
 * <p>两条路径共用同一套同步实现（{@link SyncAgent#runSyncOnce}），没有第二份逻辑。</p>
 */
public final class Main {

    /** 包内可见：{@link #execute} 不调 System.exit，供单测直接调用。 */
    Main() {
    }

    public static void main(String[] argv) {
        int code;
        try {
            code = new Main().execute(argv);
        } catch (Throwable t) {
            // CLI 允许报错，但不允许把栈糊到玩家脸上。
            System.err.println("[gtnh-sync-agent] 执行失败：" + t);
            code = SyncResult.FAILURES;
        }
        System.exit(code);
    }

    /** 便于单测：不调用 System.exit。 */
    public int execute(String[] argv) {
        CliArgs args = CliArgs.parse(argv);

        if (args.command == CliArgs.Command.HELP) {
            if (args.hasErrors()) {
                for (String error : args.errors) {
                    System.err.println("[gtnh-sync-agent] " + error);
                }
                System.err.println();
                System.err.println(CliArgs.usage());
                return SyncResult.CONFIG_ERROR;
            }
            System.out.println(CliArgs.usage());
            return SyncResult.OK;
        }

        if (args.hasErrors()) {
            for (String error : args.errors) {
                System.err.println("[gtnh-sync-agent] " + error);
            }
            return SyncResult.CONFIG_ERROR;
        }

        switch (args.command) {
            case VERSION:
                return printVersion(args);
            case INIT:
                return init(args);
            case DOCTOR:
                return doctor(args);
            case SYNC:
                return sync(args);
            default:
                System.out.println(CliArgs.usage());
                return SyncResult.OK;
        }
    }

    private int printVersion(CliArgs args) {
        if (args.json) {
            System.out.println("{\"version\":\"" + AgentVersion.VERSION + "\"}");
        } else {
            System.out.println(AgentVersion.VERSION);
        }
        return SyncResult.OK;
    }

    /**
     * 生成配置。列入退出码 2 的只有「参数缺到没法生成」——写到一半失败也算 2，
     * 因为那不是同步失败，重跑一次 init 即可。
     */
    private int init(CliArgs args) {
        Path configPath = configPath(args);
        AgentTemplates.InitOptions options = AgentTemplates.InitOptions.from(args);
        if (options.serverUrl == null || options.serverUrl.isEmpty()) {
            System.err.println("[gtnh-sync-agent] init 需要 --server-url <url>");
            return SyncResult.CONFIG_ERROR;
        }
        if (options.instancePath == null || options.instancePath.isEmpty()) {
            System.err.println("[gtnh-sync-agent] init 需要 --instance <实例目录>");
            return SyncResult.CONFIG_ERROR;
        }
        try {
            String json = AgentTemplates.toJson(options);
            boolean written = AgentTemplates.write(configPath, json, args.force);
            if (!written) {
                System.err.println("[gtnh-sync-agent] 配置已存在，未覆盖：" + configPath
                    + "（要覆盖请加 --force）");
                return SyncResult.CONFIG_ERROR;
            }
            if (!AgentTemplates.verify(configPath)) {
                System.err.println("[gtnh-sync-agent] 写入后自检失败，请检查磁盘权限：" + configPath);
                return SyncResult.CONFIG_ERROR;
            }
            if (args.json) {
                System.out.println("{\"ok\":true,\"config\":\"" + AgentTemplates.escape(configPath.toString())
                    + "\",\"version\":\"" + AgentVersion.VERSION + "\"}");
            } else {
                System.out.println("已生成配置：" + configPath);
                System.out.println("下一步：把 -javaagent 参数指向这个文件，或运行 doctor 自检。");
            }
            return SyncResult.OK;
        } catch (Throwable t) {
            System.err.println("[gtnh-sync-agent] 写配置失败：" + t);
            return SyncResult.CONFIG_ERROR;
        }
    }

    private int doctor(CliArgs args) {
        Path configPath = configPath(args);
        AgentLog log = null;
        try {
            // 自检的日志也跟配置文件放一起，并且尊重配置里的 logFile；
            // 别在实例目录里凭空多出一个 gtnh-sync-agent.log。
            AgentConfig cfg = AgentConfig.load(configPath);
            Path base = configPath.getParent();
            log = new AgentLog(resolveLogPath(cfg, base));
        } catch (Throwable ignored) {
            log = null;
        }
        try {
            Doctor.Report report = Doctor.run(configPath, log);
            printDoctor(report, args.json);
            return report.exitCode();
        } finally {
            if (log != null) {
                log.close();
            }
        }
    }

    private void printDoctor(Doctor.Report report, boolean json) {
        if (json) {
            StringBuilder out = new StringBuilder();
            out.append("{\"ok\":").append(report.allOk());
            out.append(",\"exitCode\":").append(report.exitCode());
            out.append(",\"checks\":[");
            for (int i = 0; i < report.checks.size(); i++) {
                Doctor.Check check = report.checks.get(i);
                if (i > 0) {
                    out.append(',');
                }
                out.append("{\"name\":\"").append(AgentTemplates.escape(check.name)).append("\"");
                out.append(",\"ok\":").append(check.ok);
                out.append(",\"detail\":\"").append(AgentTemplates.escape(check.detail)).append("\"}");
            }
            out.append("]}");
            System.out.println(out);
            return;
        }
        PrintStream out = System.out;
        out.println("GTNH ServerSync agent " + AgentVersion.VERSION + " 自检");
        out.println("配置文件：" + report.configPath);
        for (Doctor.Check check : report.checks) {
            out.println((check.ok ? "  [ OK ] " : "  [FAIL] ") + check.name + " - " + check.detail);
        }
        out.println(report.allOk() ? "结论：一切正常" : "结论：有检查项未通过，见上面 [FAIL] 行");
    }

    /**
     * 同步一次。CLI 才关心退出码；javaagent 那条路径永远不看（fail-open）。
     */
    private int sync(CliArgs args) {
        Path configPath = configPath(args);
        AgentConfig config = AgentConfig.load(configPath);
        if (config == null) {
            System.err.println("[gtnh-sync-agent] 配置无法读取：" + configPath);
            return SyncResult.CONFIG_ERROR;
        }
        // 命令行覆盖配置：启动器可以在不改玩家配置文件的前提下限定本次行为。
        if (args.dryRun != null) {
            config.dryRun = args.dryRun;
        }
        if (args.maxSeconds != null) {
            config.maxSeconds = args.maxSeconds;
        }
        if (args.profile != null && !args.profile.isEmpty()) {
            config.defaultProfile = args.profile;
        }

        Path jarDir = SyncAgent.agentJarDir();
        // CLI 场景下日志跟配置文件放一起：用 -jar 跑的时候 jar 的位置可能很随机
        // （比如管理台下载到实例目录，或者被人复制到别处），把 agent.log 写在 jar 旁边
        // 会散落到用户意想不到的地方。javaagent 那边保持老语义（相对 jar 目录）。
        Path logBase = configPath.getParent() != null ? configPath.getParent() : jarDir;
        Path logPath = resolveLogPath(config, logBase);
        AgentLog log = null;
        try {
            log = new AgentLog(logPath);
            SyncResult result = SyncAgent.runSyncOnce(config, jarDir, log, null);
            printSyncResult(result, args.json);
            return result.exitCode;
        } catch (Throwable t) {
            System.err.println("[gtnh-sync-agent] 同步失败：" + t);
            return SyncResult.FAILURES;
        } finally {
            if (log != null) {
                log.close();
            }
        }
    }

    private void printSyncResult(SyncResult result, boolean json) {
        if (result == null) {
            System.out.println("[gtnh-sync-agent] 没有返回结果");
            return;
        }
        if (json) {
            StringBuilder out = new StringBuilder();
            out.append("{\"ok\":").append(result.ok());
            out.append(",\"exitCode\":").append(result.exitCode);
            out.append(",\"version\":").append(result.version);
            out.append(",\"profile\":\"").append(AgentTemplates.escape(result.profile)).append("\"");
            out.append(",\"downloaded\":").append(result.downloaded);
            out.append(",\"deleted\":").append(result.deleted);
            out.append(",\"failed\":").append(result.failed);
            out.append(",\"message\":\"").append(AgentTemplates.escape(result.message)).append("\"}");
            System.out.println(out);
            return;
        }
        System.out.println("[gtnh-sync-agent] " + result.message
            + " version=" + result.version
            + " profile=" + result.profile
            + " downloaded=" + result.downloaded
            + " deleted=" + result.deleted
            + " failed=" + result.failed);
    }

    private static Path configPath(CliArgs args) {
        if (args != null && args.configPath != null && !args.configPath.isEmpty()) {
            return Paths.get(args.configPath).toAbsolutePath().normalize();
        }
        return Paths.get("agent-config.json").toAbsolutePath().normalize();
    }

    private static Path resolveLogPath(AgentConfig config, Path baseDir) {
        String name = config == null || config.logFile == null || config.logFile.isEmpty()
            ? AgentConfig.DEFAULT_LOG_FILE : config.logFile;
        Path resolved = AgentConfig.resolveRelative(baseDir, name);
        if (resolved == null) {
            resolved = Paths.get(AgentConfig.DEFAULT_LOG_FILE).toAbsolutePath().normalize();
        }
        try {
            Path parent = resolved.getParent();
            if (parent != null) {
                Files.createDirectories(parent);
            }
        } catch (Throwable ignored) {
            // 写不进日志目录时 AgentLog 自己会退化成不写，不影响同步。
        }
        return resolved;
    }
}
