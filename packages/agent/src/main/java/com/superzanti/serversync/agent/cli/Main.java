package com.superzanti.serversync.agent.cli;

import com.superzanti.serversync.agent.AgentConfig;
import com.superzanti.serversync.agent.AgentLog;
import com.superzanti.serversync.agent.AgentVersion;
import com.superzanti.serversync.agent.RunLogger;
import com.superzanti.serversync.agent.SyncAgent;
import com.superzanti.serversync.agent.SyncReport;
import com.superzanti.serversync.agent.SyncResult;
import com.superzanti.serversync.agent.ui.GuiSupport;
import com.superzanti.serversync.agent.ui.SyncDialog;
import com.superzanti.serversync.agent.ui.SyncDialogModel;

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
     *
     * <p>启动前同步（WO-08）比之前的 {@code sync} 多三件事：确认实例目录、把这一轮
     * 动了什么写进 {@code .mcsync/logs} 与 {@code .mcsync/last-sync.txt}、把失败分类成
     * 启动器能判读的退出码（3 mods 删不掉 / 4 连不上 / 5 下载或校验失败 / 6 服务端版本落后）。</p>
     */
    private int sync(CliArgs args) {
        // WO-16：退出后只上传。PostExitCommand 在游戏退出后跑，玩家不在屏幕前，不弹窗。
        if (args.uploadOnly) {
            SyncRun run = runSyncAttempt(args);
            run.close();
            return run.exitCode();
        }
        SyncRun first = runSyncAttempt(args);
        if (first.exitCode() == SyncResult.OK) {
            first.close();
            return SyncResult.OK;
        }
        SyncRun[] current = {first};
        SyncDialogModel model = SyncDialogModel.of(first.exitCode(), first.result, first.report, first.config);
        // WO-11：Windows 上失败时弹窗给玩家选「重试 / 继续启动 / 退出」；
        // 无界面时把同样内容写 stderr，行为等同「退出」。
        if (GuiSupport.canShowDialog(args.noGui)) {
            try {
                return SyncDialog.show(model, () -> {
                    current[0].close();
                    // 重试 = 再跑一次完整同步，默认带上「先上传上次的个人数据」。
                    args.uploadPending = true;
                    current[0] = runSyncAttempt(args);
                    return SyncDialogModel.of(current[0].exitCode(), current[0].result,
                        current[0].report, current[0].config);
                });
            } finally {
                current[0].close();
            }
        }
        GuiSupport.printFallback(System.err, model);
        first.close();
        return first.exitCode();
    }

    /** 一次同步尝试的产物：结果、报告、退出码、以及需要关闭的两个日志。 */
    private static final class SyncRun implements AutoCloseable {

        final int exitCode;
        final SyncResult result;
        final SyncReport report;
        final AgentConfig config;
        private final RunLogger runLogger;
        private final AgentLog techLog;

        SyncRun(int exitCode, SyncResult result, SyncReport report, AgentConfig config,
                RunLogger runLogger, AgentLog techLog) {
            this.exitCode = exitCode;
            this.result = result;
            this.report = report;
            this.config = config;
            this.runLogger = runLogger;
            this.techLog = techLog;
        }

        int exitCode() {
            return exitCode;
        }

        @Override
        public void close() {
            if (runLogger != null) {
                runLogger.close();
            }
            if (techLog != null) {
                techLog.close();
            }
        }
    }

    /**
     * 跑一次完整同步：读配置、定实例目录、写日志与摘要、算出退出码。
     *
     * <p>失败也要返回一个带退出码的 {@link SyncRun}（而不是直接 return 码），
     * 这样弹窗路径能拿到「为什么失败」并原地重试。</p>
     */
    private SyncRun runSyncAttempt(CliArgs args) {
        Path configPath = configPath(args);
        AgentConfig config = AgentConfig.load(configPath);
        if (config == null) {
            System.err.println("[gtnh-sync-agent] 配置无法读取：" + configPath);
            return new SyncRun(SyncResult.CONFIG_ERROR, null, null, null, null, null);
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
        if (args.uploadPending) {
            config.uploadPending = true;
        }
        if (args.uploadOnly) {
            config.uploadOnly = true;
        }
        if (args.instancePath != null && !args.instancePath.isEmpty()) {
            config.instancePath = args.instancePath;
        }

        Path instance = resolveInstance(args, config);
        if (instance == null) {
            System.err.println("[gtnh-sync-agent] 没有实例目录：请传 --instance <目录>，"
                + "或在配置文件的 instancePath 里写");
            return new SyncRun(SyncResult.CONFIG_ERROR, null, null, config, null, null);
        }
        if (!Files.isDirectory(instance)) {
            System.err.println("[gtnh-sync-agent] 实例目录不存在：" + instance);
            return new SyncRun(SyncResult.CONFIG_ERROR, null, null, config, null, null);
        }

        Path jarDir = SyncAgent.agentJarDir();
        Path logFile = args.logFile != null && !args.logFile.isEmpty()
            ? resolveAgainst(instance, args.logFile)
            : RunLogger.defaultLogFile(instance);
        Path summaryFile = args.summaryFile != null && !args.summaryFile.isEmpty()
            ? resolveAgainst(instance, args.summaryFile)
            : RunLogger.defaultSummaryFile(instance);
        if (args.uploadOnly) {
            // WO-16：退出后只上传不覆盖 last-sync.txt（last-upload.txt 单独写）。
            summaryFile = null;
        }

        // 技术日志（AgentLog）保持老语义：跟配置文件放一起，方便人工排查。
        Path logBase = configPath.getParent() != null ? configPath.getParent() : jarDir;
        Path techLogPath = resolveLogPath(config, logBase);
        AgentLog techLog = null;
        RunLogger runLogger = new RunLogger(logFile, summaryFile);
        try {
            techLog = new AgentLog(techLogPath);
            // CLI 是独立进程：先把 premain 留下的进程级接力状态清掉，否则同 JVM 里先跑过
            // 阻塞阶段（测试、嵌入调用）会把 mods 规则误判成「已经对齐」而跳过同步。
            SyncAgent.beginStandaloneRun();
            SyncReport report = new SyncReport();
            SyncResult result;
            int code;
            if (args.uploadOnly) {
                result = SyncAgent.runUploadOnly(config, jarDir, techLog, null, report);
                code = uploadExitCodeFor(result, report);
                int uploaded = report.uploaded();
                int uploadFailed = report.uploadFailed();
                runLogger.recordUpload(uploaded, uploadFailed);
                RunLogger.writeUploadSummary(RunLogger.defaultUploadSummaryFile(instance), uploaded, uploadFailed);
            } else {
                result = SyncAgent.runSyncOnce(config, jarDir, techLog, null, report);
                // 退出码先按失败分类映射，日志/摘要/JSON 都写映射后的码 —— 否则玩家看到的
                // last-sync.txt 里是 1，启动器实际拿到的是 4，对不上就没法排查。
                code = exitCodeFor(result, report);
            }
            SyncResult reported = result != null && result.exitCode == code
                ? result : SyncResult.withExitCode(code, result, result == null ? "" : result.message);
            if (!args.uploadOnly) {
                runLogger.recordReport(report, reported);
                runLogger.writeSummary(report, reported);
            }
            printSyncResult(reported, args.json);
            return new SyncRun(code, reported, report, config, runLogger, techLog);
        } catch (Throwable t) {
            runLogger.error("同步异常：" + t);
            if (args.uploadOnly) {
                RunLogger.writeUploadSummary(RunLogger.defaultUploadSummaryFile(instance), 0, 1);
            } else {
                runLogger.writeSummary(null, null);
            }
            SyncResult failed = args.uploadOnly
                ? SyncResult.of(SyncResult.EXIT_TRANSFER_FAILED, "upload failed: " + t)
                : null;
            int code = args.uploadOnly ? SyncResult.EXIT_TRANSFER_FAILED : SyncResult.FAILURES;
            System.err.println((args.uploadOnly ? "[gtnh-sync-agent] 退出后上传失败：" : "[gtnh-sync-agent] 同步失败：") + t);
            return new SyncRun(code, failed, null, config, runLogger, techLog);
        }
    }

    /**
     * WO-16：退出后只上传的退出码。
     *
     * <p>0 成功/无待上传；4 连不上服务端；5 上传失败（由 SyncAgent 直接给出）；
     * 2 配置或参数错误沿用现有码。{@link SyncReport.FAIL_CONNECT} 是主要判据，
     * 因为 prepare 阶段对连不上服务端给的是老常量 {@code SERVER_UNREACHABLE=3}，
     * 而 CLI 的 sync 语义里 3 是「mods 删不掉」，必须换成 4。</p>
     */
    static int uploadExitCodeFor(SyncResult result, SyncReport report) {
        if (report != null && report.hasFailure(SyncReport.FAIL_CONNECT)) {
            return SyncResult.EXIT_CONNECT_FAILED;
        }
        if (result == null) {
            return SyncResult.FAILURES;
        }
        if (result.exitCode == SyncResult.SERVER_UNREACHABLE) {
            return SyncResult.EXIT_CONNECT_FAILED;
        }
        return result.exitCode;
    }

    /**
     * 把「结果 + 失败分类」换成启动器能判读的退出码。
     *
     * <p>顺序有讲究：删不掉的 mods 最严重（带着它进游戏必崩），所以先判它；连不上服务端
     * 其次；最后才是下载/校验失败。{@link SyncResult#CONFIG_ERROR} 与版本落后直接透传。</p>
     */
    static int exitCodeFor(SyncResult result, SyncReport report) {
        if (report != null) {
            if (report.hasDeleteFailure()) {
                return SyncResult.EXIT_MODS_DELETE_FAILED;
            }
            if (report.hasFailure(SyncReport.FAIL_VERSION)) {
                return SyncResult.EXIT_SERVER_STALE;
            }
            if (report.hasFailure(SyncReport.FAIL_CONNECT)) {
                return SyncResult.EXIT_CONNECT_FAILED;
            }
            if (report.hasTransferFailure()) {
                return SyncResult.EXIT_TRANSFER_FAILED;
            }
        }
        return result == null ? SyncResult.FAILURES : result.exitCode;
    }

    /** 相对路径按实例目录解析，绝对路径原样归一化。 */
    private static Path resolveAgainst(Path instance, String value) {
        Path path = Paths.get(value);
        return path.isAbsolute() ? path.normalize() : instance.resolve(path).normalize();
    }

    /**
     * 实例目录：命令行 {@code --instance} 最优先，其次配置里的 {@code instancePath}。
     * 两个都没有就返回 null，由调用方按「参数错误」处理。
     */
    private static Path resolveInstance(CliArgs args, AgentConfig config) {
        String value = args.instancePath;
        if ((value == null || value.isEmpty()) && config != null) {
            value = config.instancePath;
        }
        if (value == null || value.isEmpty()) {
            return null;
        }
        try {
            Path path = Paths.get(value);
            return path.isAbsolute() ? path.normalize() : path.toAbsolutePath().normalize();
        } catch (Throwable t) {
            return null;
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
