package com.superzanti.serversync.agent;

import java.io.File;
import java.io.IOException;
import java.lang.instrument.Instrumentation;
import java.net.URL;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Java agent entry point.
 *
 * premain / agentmain must never throw and must never leave the game JVM in a broken state:
 * every failure is caught and written to the log (fail open for everything except the
 * mods blocking phase, which may deliberately stop the launch — see
 * {@link AgentConfig#modsBlockingFailClosed}). The startup flow is:
 * create the log → install the stdin tee → align {@code mods} on the calling thread
 * (bounded by {@code modsBlockingSeconds}) → hand the rest to a daemon worker.
 */
public class SyncAgent {
    private static final String DEFAULT_CONFIG_NAME = "gtnh-sync-agent.json";
    private static final String DEFAULT_LOG_NAME = "gtnh-sync-agent.log";
    private static final long WORKER_JOIN_MILLIS = 20_000L;

    private static volatile SyncSession session;
    private static volatile Thread workerThread;
    private static volatile boolean hookRegistered;
    /** 阻塞阶段完成的 mods 规则 path，后台同步据此跳过。 */
    private static volatile Set<String> completedBlockingRules = Collections.emptySet();
    /** 阻塞阶段与后台共用的准备结果（只消费一次）。 */
    private static volatile SyncPreparation preparedForWorker;

    public static void premain(String args, Instrumentation inst) {
        run(args);
    }

    public static void agentmain(String args, Instrumentation inst) {
        run(args);
    }

    private SyncAgent() {
    }

    /**
     * 单进程命令行（启动前同步）开跑前调用：把 premain 留下的进程级状态清干净。
     *
     * <p>{@code completedBlockingRules} 与 {@code preparedForWorker} 是给同一个进程里
     * 「阻塞阶段 → 后台线程」接力用的。CLI 是独立进程，本来就不该继承它们；测试里同一个
     * JVM 先跑过阻塞阶段再跑 CLI 时，不清就会把 mods 规则当成「已经对齐过」直接跳过，
     * 同步变成空转。</p>
     */
    public static void beginStandaloneRun() {
        completedBlockingRules = Collections.emptySet();
        preparedForWorker = null;
    }

    private static void run(String args) {
        AgentLog log = null;
        boolean started = false;
        try {
            Path jarDir = agentJarDir();
            Path configPath = resolveConfigPath(args, jarDir);
            AgentConfig config = AgentConfig.load(configPath);

            String logName = (config != null && config.logFile != null && !config.logFile.isEmpty())
                ? config.logFile : DEFAULT_LOG_NAME;
            Path logPath = AgentConfig.resolveRelative(jarDir, logName);
            log = new AgentLog(logPath);

            if (config == null) {
                log.warn("config missing or invalid, sync skipped: " + configPath);
                System.out.println("[gtnh-sync-agent] sync skipped: config not found");
                return;
            }

            StdinReplayStream stdin = StdinReplayStream.install(log);
            started = true;
            // 先在当前线程把 mods 对齐（0.5.0 的核心改动），必要时拦下启动；之后再转后台。
            runModsBlockingPhase(config, jarDir, log, stdin, ExitHandler.system());
            startWorker(config, jarDir, log, stdin);
        } catch (Throwable t) {
            try {
                if (log != null) {
                    log.error("unexpected failure: " + t);
                }
            } catch (Throwable ignored) {
                // Swallow.
            }
            try {
                System.out.println("[gtnh-sync-agent] sync skipped: unexpected error");
            } catch (Throwable ignored) {
                // Swallow.
            }
        } finally {
            if (!started && log != null) {
                log.close();
            }
        }
    }

    private static void startWorker(AgentConfig config, Path jarDir, AgentLog log, StdinReplayStream stdin) {
        Thread worker = new Thread(() -> {
            try {
                runSyncOnce(config, jarDir, log, stdin);
            } catch (Throwable t) {
                // 兜底：runSyncOnce 已经吞了异常，这里再保一层，绝不让 worker 抛出到 JVM。
                log.error("sync worker failed: " + t);
            }
        }, "gtnh-sync-worker");
        worker.setDaemon(true);
        workerThread = worker;
        registerShutdownHook(log);
        worker.start();
    }

    private static synchronized void registerShutdownHook(AgentLog log) {
        if (hookRegistered) {
            return;
        }
        hookRegistered = true;
        Thread hook = new Thread(() -> {
            try {
                Thread worker = workerThread;
                if (worker != null && worker.isAlive()) {
                    worker.join(WORKER_JOIN_MILLIS);
                }
                SyncSession current = session;
                if (current == null) {
                    log.info("shutdown: no sync session, nothing to submit");
                    return;
                }
                Submitter.run(current, log);
            } catch (Throwable t) {
                try {
                    log.warn("shutdown hook failed: " + t);
                } catch (Throwable ignored) {
                    // Swallow.
                }
            } finally {
                log.close();
            }
        }, "gtnh-sync-shutdown");
        try {
            Runtime.getRuntime().addShutdownHook(hook);
        } catch (Throwable t) {
            log.warn("cannot register shutdown hook: " + t);
        }
    }

    /**
     * 同步一次并返回结果。CLI 的 {@code sync} 走这里，javaagent 的 worker 也走这里。
     *
     * <p>不做任何进程级操作（不 exit、不写 System.exit），失败以 {@link SyncResult} 表达，
     * 让调用方决定退出码——javaagent 那边永远不看退出码，CLI 那边据此返回。</p>
     */
    public static SyncResult runSyncOnce(AgentConfig config, Path jarDir, AgentLog log, StdinReplayStream stdin) {
        return runSyncOnce(config, jarDir, log, stdin, null);
    }

    /**
     * 同上，但把这一轮的动作级细节收进 {@code report}（启动前同步用）。
     *
     * <p>{@code report} 非 null 时多两件事：给 runner 挂观察者，以及在一开始就拒绝
     * 「服务端版本比本机已同步版本还低」的情况——服务端回滚了，客户端按它同步等于降级，
     * 只能拦下来人工看。javaagent 路径不传 report，行为与之前完全一致。</p>
     */
    public static SyncResult runSyncOnce(AgentConfig config, Path jarDir, AgentLog log,
                                          StdinReplayStream stdin, SyncReport report) {
        try {
            return sync(config, jarDir, log, stdin, report);
        } catch (Throwable t) {
            log.error("sync failed: " + t);
            if (report != null) {
                report.addFailure(SyncReport.FAIL_OTHER, "", "同步异常：" + t);
            }
            return SyncResult.of(SyncResult.FAILURES, "sync failed: " + t);
        }
    }

    /**
     * WO-16：退出游戏后只上传上次会话改过的乙类文件。
     *
     * <p>只做 {@link #prepare} + {@link PendingUploads#run}，不进入下载、合并、清理目录，
     * 也不改 {@code state.version} / {@code alignedAt} / {@code profile}（只由
     * PendingUploads 更新 {@code lastUploadedAt}）。上报只更新 {@code report} 的上传计数。</p>
     */
    public static SyncResult runUploadOnly(AgentConfig config, Path jarDir, AgentLog log,
                                           StdinReplayStream stdin, SyncReport report) {
        try {
            SyncPreparation prep = prepare(config, jarDir, log, stdin);
            if (!prep.ok()) {
                recordPrepFailure(report, prep.failure);
                return prep.failure;
            }
            PendingUploads.Result upload = PendingUploads.run(prep.session, prep.stateStore, prep.state, log);
            if (report != null) {
                report.uploaded(upload.uploaded);
                report.uploadFailed(upload.failed);
            }
            if (upload.failed > 0 && upload.uploaded == 0) {
                return SyncResult.of(SyncResult.EXIT_TRANSFER_FAILED, "upload failed");
            }
            return SyncResult.done(0, 0, 0, prep.manifest.version, prep.profile);
        } catch (Throwable t) {
            log.error("upload-only failed: " + t);
            return SyncResult.of(SyncResult.EXIT_TRANSFER_FAILED, "upload failed: " + t);
        }
    }

    private static SyncResult sync(AgentConfig config, Path jarDir, AgentLog log,
                                   StdinReplayStream stdin, SyncReport report) {
        long startedNanos = System.nanoTime();
        SyncPreparation prep = takePrepared();
        if (prep == null || !prep.ok()) {
            prep = prepare(config, jarDir, log, stdin);
        }
        if (!prep.ok()) {
            recordPrepFailure(report, prep.failure);
            return prep.failure;
        }
        Path instance = prep.instance;
        String profile = prep.profile;
        SyncHttp http = prep.http;
        Manifest manifest = prep.manifest;
        SyncSession current = prep.session;
        StateStore stateStore = prep.stateStore;
        StateStore.State state = prep.state;
        boolean full = prep.full;

        if (report != null) {
            report.dryRun(config.dryRun);
            report.manifest(manifest.version);
            if (state.version > 0 && manifest.version < state.version) {
                String detail = "服务端版本 " + manifest.version + " 低于本机已同步版本 " + state.version;
                log.error(detail + "，拒绝同步（服务端回滚了？）");
                report.addFailure(SyncReport.FAIL_VERSION, "", detail);
                return SyncResult.of(SyncResult.FAILURES, detail);
            }
        }

        // WO-10：先把上次会话改过的乙类文件传上去，再开始下载。
        // 失败只 WARN：上传不阻断启动，也不改退出码。
        if (config.uploadPending) {
            PendingUploads.Result upload = PendingUploads.run(current, stateStore, state, log);
            if (report != null) {
                report.uploaded(upload.uploaded);
                report.uploadFailed(upload.failed);
            }
            // WO-15：上传会把服务端版本抬高一版，个人文件的 sha256 跟着变。
            // 不刷新清单的话本轮下载仍按上传前的旧 hash 校验，首跑必报 hash mismatch。
            if (upload.uploaded > 0) {
                Manifest refreshed = http.fetchManifest(profile);
                if (refreshed != null) {
                    manifest = refreshed;
                    prep.manifest = refreshed;
                    current.unionRules.clear();
                    current.keyRules.clear();
                    collectRules(current, refreshed);
                    current.manifestVersion = refreshed.version;
                    if (report != null) {
                        report.manifest(refreshed.version);
                    }
                    log.info("manifest refreshed after upload: version=" + refreshed.version);
                    if (report != null && state.version > 0 && manifest.version < state.version) {
                        String detail = "服务端版本 " + manifest.version + " 低于本机已同步版本 " + state.version;
                        log.error(detail + "，拒绝同步（服务端回滚了？）");
                        report.addFailure(SyncReport.FAIL_VERSION, "", detail);
                        return SyncResult.of(SyncResult.FAILURES, detail);
                    }
                } else {
                    log.warn("manifest refresh after upload failed, continuing with version " + manifest.version);
                }
            }
        }

        long deadline = System.nanoTime() + (long) config.maxSeconds * 1_000_000_000L;
        SyncRunner runner = new SyncRunner(config, log, http, instance, deadline);
        if (report != null) {
            runner.setObserver(report);
        }

        int authoritativePlanned = 0;
        for (DirRule rule : manifest.dirs) {
            if (rule == null || !rule.isAuthoritativeMirror()) {
                continue;
            }
            if (isModsRuleHandledByBlockingPhase(rule)) {
                // 阻塞阶段已经把这批文件对齐完了（含空目录清理），后台别再扫一遍。
                log.info("mods rule already aligned in blocking phase, skipped: " + rule.path);
                continue;
            }
            String localName = localRoot(rule);
            if (localName == null || localName.isEmpty()) {
                log.warn("skipping authoritative rule with empty local path");
                continue;
            }
            Path dirRoot = resolveLocal(instance, localName);
            List<SyncPlanner.LocalFile> localFiles = listLocalFiles(instance, dirRoot, full, log);
            List<String> whitelist = configWhitelistFor(rule, manifest);
            List<ActionEntry> plan = SyncPlanner.plan(
                rule.path, manifest.files, localFiles, config.ignoreGlobs, config.keepGlobs, full, whitelist);
            authoritativePlanned += plan.size();
            if (whitelist != null) {
                logServerMissingWhitelistEntries(plan, log, report);
            }
            // config 覆盖前先留一份本地旧内容，落地后比一次键级差异（WO-09）。
            Map<String, byte[]> configBefore = whitelist == null || report == null
                ? null
                : snapshotConfigBytes(instance, plan, log);
            runner.execute(plan);
            if (configBefore != null) {
                recordConfigKeyChanges(report, instance, configBefore, plan, log);
            }
            // Empty-dir cleanup belongs to authoritative dirs only.
            runner.cleanupEmptyDirs(dirRoot);
            if (runner.isBudgetExceeded()) {
                break;
            }
        }
        int authoritativeDownloaded = runner.getDownloaded();
        int authoritativeDeleted = runner.getDeleted();
        int authoritativeFailed = runner.getFailed();

        int unionPlanned = 0;
        int unionSkipped = 0;
        int unionUpToDate = 0;
        int unionLocalOnly = 0;
        int unionLocalNewer = 0;
        List<String> keptLocalCopies = new ArrayList<>();
        // union 规划要看「服务端这轮拥有什么」才能判本地是否更新，先把 baseline 从清单填好。
        recordBaseline(current, manifest, log);
        for (DirRule rule : manifest.dirs) {
            if (rule == null || !rule.isUnion() || !"union".equalsIgnoreCase(rule.mode)) {
                continue;
            }
            String localName = localRoot(rule);
            if (localName == null || localName.isEmpty()) {
                log.warn("skipping union rule with empty local path");
                continue;
            }
            Path dirRoot = resolveLocal(instance, localName);
            List<SyncPlanner.LocalFile> localFiles = listLocalFiles(instance, dirRoot, true, log);
            List<ActionEntry> plan = SyncPlanner.planUnion(
                rule.path, manifest.files, localFiles, current.baseline, current.startedAtMillis);
            unionPlanned += plan.size();
            for (ActionEntry entry : plan) {
                if (entry.action != EAction.SKIP) {
                    continue;
                }
                unionSkipped++;
                String reason = entry.reason == null ? "" : entry.reason;
                if ("local-only".equals(reason)) {
                    unionLocalOnly++;
                } else if ("local-newer".equals(reason)) {
                    unionLocalNewer++;
                    keptLocalCopies.add(entry.path);
                } else {
                    unionUpToDate++;
                }
            }
            runner.execute(plan);
            if (runner.isBudgetExceeded()) {
                break;
            }
        }
        // 保住了本地副本就点名，最多 10 条：这是正常行为，用 INFO 不用 WARN。
        for (int i = 0; i < keptLocalCopies.size() && i < 10; i++) {
            log.info("union kept local copy (server copy older): " + keptLocalCopies.get(i));
        }
        if (keptLocalCopies.size() > 10) {
            log.info("... and " + (keptLocalCopies.size() - 10) + " more");
        }
        int unionDownloaded = runner.getDownloaded() - authoritativeDownloaded;
        int unionFailed = runner.getFailed() - authoritativeFailed;

        mergeKeyRules(current, manifest, instance, http, log, report);

        runner.cleanupTemp();

        state.version = manifest.version;
        state.alignedAt = Instant.now().toString();
        state.profile = profile;
        state.downloaded = runner.getDownloaded();
        state.deleted = runner.getDeleted();
        if (config.dryRun) {
            // dryRun 不许动状态文件：否则下次真跑会以为已对齐而跳过校验。
            log.info("[dryRun] state file not updated");
        } else {
            stateStore.write(state);
        }

        current.manifestVersion = manifest.version;

        log.info(String.format(
            "sync done: version=%d profile=%s mode=%s authoritative(planned=%d downloaded=%d deleted=%d failed=%d)"
                + " union(rules=%d planned=%d skipped=%d skipped(up-to-date)=%d skipped(local-only)=%d"
                + " skipped(local-newer)=%d downloaded=%d failed=%d)",
            manifest.version, profile, full ? "full" : "quick",
            authoritativePlanned, authoritativeDownloaded, authoritativeDeleted, authoritativeFailed,
            current.unionRules.size(), unionPlanned, unionSkipped,
            unionUpToDate, unionLocalOnly, unionLocalNewer, unionDownloaded, unionFailed));
        if (report != null) {
            report.elapsed((System.nanoTime() - startedNanos) / 1_000_000L);
        }
        System.out.println("[gtnh-sync-agent] version=" + manifest.version
            + " profile=" + profile
            + " downloaded=" + runner.getDownloaded()
            + " deleted=" + runner.getDeleted());
        return SyncResult.done(runner.getDownloaded(), runner.getDeleted(), runner.getFailed(),
            manifest.version, profile);
    }

    /** 准备阶段就失败（配置/连不上）时，把原因记进报告，供截图与摘要解释。 */
    private static void recordPrepFailure(SyncReport report, SyncResult failure) {
        if (report == null || failure == null) {
            return;
        }
        String message = failure.message == null ? "" : failure.message;
        if (failure.exitCode == SyncResult.CONFIG_ERROR) {
            report.addFailure(SyncReport.FAIL_OTHER, "", "配置错误：" + message);
        } else {
            report.addFailure(SyncReport.FAIL_CONNECT, "", "未获取清单（无法连接服务端）：" + message);
        }
    }

    /**
     * 准备一轮同步所需的一切：实例目录、档案、清单、会话、状态文件。
     *
     * <p>mods 阻塞阶段与后台同步共用这一份结果：启动时只取一次清单，两边看的是同一份
     * {@code state.json}，也不会出现「阻塞阶段按新版本对齐、后台按旧版本再删一遍」。</p>
     */
    static SyncPreparation prepare(AgentConfig config, Path jarDir, AgentLog log, StdinReplayStream stdin) {
        SyncPreparation prep = new SyncPreparation();
        if (config.serverUrl == null || config.serverUrl.isEmpty()) {
            log.warn("serverUrl not configured, sync skipped");
            System.out.println("[gtnh-sync-agent] sync skipped: no serverUrl");
            prep.failure = SyncResult.of(SyncResult.CONFIG_ERROR, "serverUrl not configured");
            return prep;
        }
        Path instance = resolveInstance(config);
        if (instance == null || !Files.isDirectory(instance)) {
            log.warn("instance path not found, sync skipped: " + config.instancePath);
            System.out.println("[gtnh-sync-agent] sync skipped: instance not found");
            prep.failure = SyncResult.of(SyncResult.CONFIG_ERROR, "instance path not found: " + config.instancePath);
            return prep;
        }
        prep.instance = instance;

        String profile = resolveProfile(config, jarDir, instance, stdin, log);
        prep.profile = profile;

        SyncHttp http = new SyncHttp(config, log);
        prep.http = http;
        Manifest manifest = http.fetchManifest(profile);
        if (manifest == null) {
            log.warn("cannot reach server or manifest invalid, sync skipped");
            System.out.println("[gtnh-sync-agent] sync skipped: cannot reach server");
            prep.failure = SyncResult.of(SyncResult.SERVER_UNREACHABLE, "cannot reach server or manifest invalid");
            return prep;
        }
        prep.manifest = manifest;

        SyncSession current = new SyncSession(config, log, http, instance, profile);
        current.manifestVersion = manifest.version;
        collectRules(current, manifest);
        session = current;
        prep.session = current;

        // 状态文件必须跟着实例走：同一台机器上多个整合包实例若共用一个 state.json，
        // 会互相把 version 覆盖成对方的，导致每次启动都判成 full 全量校验。
        StateStore stateStore = new StateStore(resolveStateFile(config, instance, jarDir), log);
        prep.stateStore = stateStore;
        StateStore.State state = stateStore.read();
        prep.state = state;
        prep.full = config.fullCheck || state.version != manifest.version;
        return prep;
    }

    /** 阻塞阶段算好的准备结果，交给后台那次 sync 直接用掉。 */
    static void offerPrepared(SyncPreparation prep) {
        preparedForWorker = prep;
    }

    private static SyncPreparation takePrepared() {
        SyncPreparation prep = preparedForWorker;
        preparedForWorker = null;
        return prep;
    }

    /**
     * 阻塞阶段是否已经把这条 mods 规则对齐完了。只有「跑过、没超时、没错过文件」才算完成。
     */
    private static boolean isModsRuleHandledByBlockingPhase(DirRule rule) {
        if (rule == null || !"mods".equals(rule.path) || !rule.isAuthoritativeMirror()) {
            return false;
        }
        Set<String> done = completedBlockingRules;
        return done != null && done.contains(rule.path);
    }

    /**
     * 阻塞阶段（premain 里、游戏主类加载之前）先对齐 mods 目录，再按开关决定是否拦下启动。
     *
     * <p>这是 0.5.0 的核心行为变更：以前 premain 只起一个后台线程就返回，mods 往往是
     * 游戏已经加载完之后才对上，玩家进服就是「mod 版本不匹配」。</p>
     */
    static ModsBlockingPhase.Result runModsBlockingPhase(AgentConfig config, Path jarDir, AgentLog log,
                                                         StdinReplayStream stdin, ExitHandler exitHandler) {
        ModsBlockingPhase.Result result = new ModsBlockingPhase.Result();
        try {
            if (config == null || !config.modsBlocking || config.modsBlockingSeconds <= 0 || config.dryRun) {
                return result;
            }
            if (config.serverUrl == null || config.serverUrl.isEmpty()) {
                return result;
            }
            SyncPreparation prep = prepare(config, jarDir, log, stdin);
            if (!prep.ok()) {
                // 取不到清单：按文档只 WARN 一行就直接放行，不重试、不阻塞。
                log.warn("mods blocking phase skipped: " + prep.failure.message);
                return result;
            }
            result = ModsBlockingPhase.run(config, log, prep);
            completedBlockingRules = result.completedRules;
            // 同一份准备结果交给后台，避免再拉一次清单、再读一次 state。
            offerPrepared(prep);
            int exitCode = ModsBlockingPhase.decideExit(config, log, result);
            if (exitCode != SyncResult.OK) {
                ExitHandler handler = exitHandler == null ? ExitHandler.system() : exitHandler;
                handler.exit(exitCode);
            }
            return result;
        } catch (Throwable t) {
            log.error("mods blocking phase failed: " + t);
            return result;
        }
    }

    /**
     * 状态文件落盘位置。
     *
     * <p>默认 {@code state.json} 解析到<b>实例目录</b>下，不是 jar 目录：jar 是全机器共用的，
     * 而「同步到哪个版本」是每个实例自己的事。配置里写绝对路径则按绝对路径。
     * 老的默认值 {@code gtnh-sync-state.json}（jar 同目录）保留兼容：只有显式配置才用它。</p>
     */
    static Path resolveStateFile(AgentConfig config, Path instance, Path jarDir) {
        String value = config == null || config.stateFile == null || config.stateFile.isEmpty()
            ? AgentConfig.DEFAULT_STATE_FILE : config.stateFile;
        try {
            Path candidate = java.nio.file.Paths.get(value);
            if (candidate.isAbsolute()) {
                return candidate.normalize();
            }
            if (SafePaths.isWindows()) {
                // 防御：/foo 这种在 Windows 上是「当前盘根」，不是绝对路径的意外情况。
                Path rooted = instance.getRoot();
                if (rooted != null && candidate.startsWith(rooted)) {
                    return instance.resolve(candidate).normalize();
                }
            }
            return instance.resolve(candidate).normalize();
        } catch (Throwable t) {
            return instance.resolve(AgentConfig.DEFAULT_STATE_FILE);
        }
    }

    private static String resolveProfile(AgentConfig config, Path jarDir, Path instance,
                                         StdinReplayStream stdin, AgentLog log) {
        String fromStdin = null;
        try {
            long waitMillis = Math.max(0, config.usernameWaitSeconds) * 1000L;
            fromStdin = stdin == null ? null : stdin.awaitUsername(waitMillis);
        } catch (Throwable t) {
            fromStdin = null;
        }

        // (1) 配置里 accounts 显式映射的账号最可信——对应关系是人手写的。
        if (fromStdin != null && !fromStdin.isEmpty()) {
            String mapped = ProfileResolver.mapExplicit(config, fromStdin);
            if (mapped != null) {
                log.info("profile=" + mapped + " from=accounts-map user=" + fromStdin);
                return mapped;
            }
            // 没在映射里就别拿它当档案名：真实启动时这个值可能是个无意义的占位串
            // （本机实测见过 "param"），一旦当档案用，所有人的并集档会串进同一个档案。
            log.info("stdin 的账号 " + fromStdin + " 不在 accounts 映射里，改看 Prism 账号库");
        }

        Path accountsFile = null;
        try {
            if (config.prismAccountsFile != null && !config.prismAccountsFile.isEmpty()) {
                accountsFile = AgentConfig.resolveRelative(jarDir, config.prismAccountsFile);
            } else {
                accountsFile = ProfileResolver.findPrismAccountsFile(instance);
            }
        } catch (Throwable ignored) {
            accountsFile = null;
        }
        String active = ProfileResolver.readActiveUsername(accountsFile);
        if (active != null && !active.isEmpty()) {
            String mapped = ProfileResolver.mapExplicit(config, active);
            String profile = mapped != null
                ? mapped
                : (ProfileResolver.isValidProfile(active)
                    ? active
                    : ProfileResolver.mapUsername(config, null));
            log.info("profile=" + profile + " from=accounts.json user=" + active
                + " file=" + accountsFile);
            return profile;
        }

        // (3) 账号库也没有（非 Prism 启动器）：退回 stdin 那个原始账号名。
        if (fromStdin != null && !fromStdin.isEmpty() && ProfileResolver.isValidProfile(fromStdin)) {
            log.info("profile=" + fromStdin + " from=stdin-raw user=" + fromStdin);
            return fromStdin;
        }

        String profile = ProfileResolver.mapUsername(config, null);
        log.info("profile=" + profile + " from=defaultProfile");
        return profile;
    }

    private static void collectRules(SyncSession session, Manifest manifest) {
        for (DirRule rule : manifest.dirs) {
            if (rule == null) {
                continue;
            }
            if (rule.isUnion() && "union".equalsIgnoreCase(rule.mode)) {
                session.unionRules.add(rule);
            } else if (rule.isLineUnion()) {
                session.keyRules.add(rule);
            }
        }
    }

    /**
     * 「按项合并」：把服务端那份按键行/配置项合并进本地文件。命中多少条规则就合多少个文件
     * （options.txt 之外，config 里被选成「按项合并」的单个配置文件也走这里）。
     *
     * <p>dryRun 下必须只报告不落盘——否则「预览」会改掉真实文件，这个开关就没意义了。</p>
     */
    private static void mergeKeyRules(SyncSession session, Manifest manifest, Path instance,
                                      SyncHttp http, AgentLog log, SyncReport report) {
        for (DirRule rule : session.keyRules) {
            if (rule == null) {
                continue;
            }
            if (session.config != null && session.config.dryRun) {
                log.info("[dryRun] would merge server key lines into " + localRoot(rule));
                continue;
            }
            mergeOneKeyRule(rule, manifest, instance, http, log, report);
        }
    }

    private static void mergeOneKeyRule(DirRule rule, Manifest manifest, Path instance,
                                        SyncHttp http, AgentLog log, SyncReport report) {
        ManifestFile keyFile = null;
        for (ManifestFile file : manifest.files) {
            if (file != null && file.dir != null && file.dir.equals(rule.path)) {
                keyFile = file;
                break;
            }
        }
        if (keyFile == null) {
            log.info(rule.path + ": key file not present in manifest, skipped");
            if (report != null) {
                report.addFailure(SyncReport.FAIL_OTHER, localRoot(rule),
                    localRoot(rule) + " 库里没有这个白名单文件，未覆盖");
            }
            return;
        }
        byte[] bytes = http.fetchBytes(keyFile.path);
        if (bytes == null) {
            log.warn(rule.path + ": key file download failed, skipped: " + keyFile.path);
            if (report != null) {
                report.addFailure(SyncReport.FAIL_DOWNLOAD, localRoot(rule),
                    localRoot(rule) + " 下载失败，未合并配置项");
            }
            return;
        }
        String localName = localRoot(rule);
        if (localName == null || localName.isEmpty()) {
            log.warn(rule.path + ": local path is empty, skipped");
            return;
        }
        Path local = resolveLocal(instance, localName);
        if (local == null) {
            log.warn(rule.path + ": local path is unsafe, skipped: " + localName);
            return;
        }
        String style = rule.keyStyle != null && !rule.keyStyle.isEmpty() ? rule.keyStyle : keyFile.keyStyle;
        OptionsKeyMerger.Result result = OptionsKeyMerger.merge(local, bytes, rule.linePrefix, style, log);
        if (result.created) {
            log.info(localName + " created with " + result.keyLines + " server key lines");
        } else if (result.changed) {
            log.info(localName + " merged, " + result.keyLines + " key lines");
        } else {
            log.info(localName + " unchanged (" + result.keyLines + " key lines)");
        }
        if (report != null && (result.created || result.changed)) {
            report.addConfigMerged(localName, result.keyLines, result.created);
        }
    }

    /**
     * Record what the server already owns for the union dirs, straight from the
     * startup manifest: instance-relative path -> sha256. Files the manifest
     * does not list (or lists without a hash) stay unknown on purpose, so the
     * exit submitter uploads them.
     */
    private static void recordBaseline(SyncSession session, Manifest manifest, AgentLog log) {
        int count = 0;
        synchronized (session) {
            for (ManifestFile file : manifest.files) {
                if (file == null || file.isServerOwned()) {
                    continue;
                }
                boolean unionFile = false;
                for (DirRule rule : session.unionRules) {
                    if (rule != null && rule.path != null && rule.path.equals(file.dir)) {
                        unionFile = true;
                        break;
                    }
                }
                if (!unionFile) {
                    continue;
                }
                String key = file.clientPath();
                if (key == null || key.isEmpty() || file.sha256 == null || file.sha256.isEmpty()) {
                    continue;
                }
                session.baseline.put(key, file.sha256);
                count++;
            }
        }
        log.log("DEBUG", "baseline recorded from server manifest: " + count + " file(s)");
    }

    static String localRoot(DirRule rule) {
        if (rule == null) {
            return "";
        }
        if (rule.localPath != null && !rule.localPath.isEmpty()) {
            return rule.localPath;
        }
        return rule.path;
    }

    /**
     * 把清单/规则里的相对路径解析到实例目录下。
     *
     * <p>只做结构校验（不许绝对路径、不许 {@code ..} 跑出实例）。这里<b>有意</b>不跟随链接后
     * 再比对真实路径：写入阶段允许用户把某个子目录设成 junction（把 journeymap 挪到别的盘是
     * 合法用法）。删除侧另有更严格的 {@link SafePaths#resolveForDelete}。</p>
     */
    private static Path resolveLocal(Path instance, String relativePosixPath) {
        if (relativePosixPath == null || relativePosixPath.isEmpty()) {
            return instance;
        }
        return SafePaths.resolveWithin(instance, relativePosixPath);
    }

    /**
     * config 规则该用的白名单：只有 {@code config} 目录（含其下的子目录规则）吃这个开关。
     *
     * <p>mods／resourcepacks 等目录必须继续整目录镜像——白名单只管 config，
     * 拿它去过滤 mods 会漏装 mod（工单明确「只影响 config 目录」）。</p>
     *
     * <p>返回 {@code null} 表示「按老行为处理」：清单里没有这个字段
     * （老服务端）或规则不是 config。返回空列表表示「白名单配了但一条都没有」，
     * 语义是**不同步任何 config**，与 null 相反。</p>
     */
    static List<String> configWhitelistFor(DirRule rule, Manifest manifest) {
        if (rule == null || manifest == null || manifest.configWhitelist == null) {
            return null;
        }
        String path = rule.path == null ? "" : rule.path.replace('\\', '/');
        if (!path.equals("config") && !path.startsWith("config/")) {
            return null;
        }
        return manifest.configWhitelist;
    }

    /** 白名单内但库里没有的本地文件：保留不动，只留一行 WARN 让人知道它没被同步。 */
    private static void logServerMissingWhitelistEntries(List<ActionEntry> plan, AgentLog log, SyncReport report) {
        for (ActionEntry entry : plan) {
            if (entry != null && entry.action == EAction.SKIP && "server-missing".equals(entry.reason)) {
                String message = "库中无此白名单文件：" + entry.path + "（本地保留，不删除）";
                log.warn(message);
                if (report != null) {
                    report.addWarning(message);
                }
            }
        }
    }

    /** 执行前把计划里要覆盖的 config 文件的旧内容读进内存（只读，不动文件）。 */
    private static Map<String, byte[]> snapshotConfigBytes(Path instance, List<ActionEntry> plan, AgentLog log) {
        Map<String, byte[]> before = new LinkedHashMap<>();
        for (ActionEntry entry : plan) {
            if (entry == null || entry.action != EAction.DOWNLOAD) {
                continue;
            }
            try {
                Path target = resolveLocal(instance, entry.path);
                if (target != null && Files.isRegularFile(target)) {
                    before.put(entry.path, Files.readAllBytes(target));
                }
            } catch (RuntimeException | IOException e) {
                log.warn("读取本地配置旧内容失败，跳过键级比较：" + entry.path + "（" + e + "）");
            }
        }
        return before;
    }

    /**
     * 覆盖完成后算键级差异，记进报告：日志与摘要里的
     * {@code UsageMultiplier: 1.0 -> 0.5} 就来自这里。
     *
     * <p>口径与 {@link CfgDiff} 一致（= 服务端 {@code cfgdiff.ts}）。本地原本没有这个文件
     * 或文件是二进制/非 UTF-8 时不做键级比较，只算整文件覆盖——编造键差异比不报更糟。</p>
     */
    private static void recordConfigKeyChanges(SyncReport report, Path instance,
                                               Map<String, byte[]> before, List<ActionEntry> plan,
                                               AgentLog log) {
        if (report == null) {
            return;
        }
        for (ActionEntry entry : plan) {
            if (entry == null || entry.action != EAction.DOWNLOAD) {
                continue;
            }
            byte[] oldBytes = before.get(entry.path);
            if (oldBytes == null) {
                // 本地原本没有：新增文件，没有「旧值 → 新值」可比。
                continue;
            }
            byte[] newBytes;
            try {
                Path target = resolveLocal(instance, entry.path);
                if (target == null || !Files.isRegularFile(target)) {
                    continue;
                }
                newBytes = Files.readAllBytes(target);
            } catch (RuntimeException | IOException e) {
                log.warn("读取落地后的配置失败，跳过键级比较：" + entry.path + "（" + e + "）");
                continue;
            }
            if (Arrays.equals(oldBytes, newBytes)) {
                continue;
            }
            List<CfgDiff.Change> changes = CfgDiff.diffText(oldBytes, newBytes);
            if (changes == null || changes.isEmpty()) {
                continue;
            }
            for (CfgDiff.Change change : changes) {
                report.addKeyChange(entry.path, change.key, change.oldValue, change.newValue);
            }
        }
    }

    /**
     * 列出 dirRoot 下（或 singleFile 本身）的文件，<b>跳过链接目录</b>。
     *
     * <p>这是 junction 误删事故的第一道闸：只要扫描不列出来，这些文件就永远不会被计划成
     * 「服务端没有的多余文件」，也就永远不会被删。</p>
     */
    static List<SyncPlanner.LocalFile> listLocalFiles(Path instance, Path dirRoot, boolean withHash, AgentLog log) {
        List<SyncPlanner.LocalFile> out = new ArrayList<>();
        if (dirRoot == null) {
            return out;
        }
        // 单文件级别的 union 规则：根是文件本身，直接当一条记录。
        boolean singleFile = Files.isRegularFile(dirRoot, java.nio.file.LinkOption.NOFOLLOW_LINKS);
        if (!singleFile && !Files.isDirectory(dirRoot, java.nio.file.LinkOption.NOFOLLOW_LINKS)) {
            return out;
        }
        List<Path> targets;
        try {
            if (singleFile) {
                targets = new ArrayList<>();
                targets.add(dirRoot);
            } else {
                targets = SafePaths.walkRegularFiles(dirRoot, log);
            }
        } catch (Throwable t) {
            log.warn("local scan failed for " + dirRoot + ": " + t);
            return out;
        }
        for (Path file : targets) {
            try {
                String rel = instance.relativize(file).toString().replace(File.separatorChar, '/');
                long size = Files.size(file);
                long mtime = SyncPlanner.LocalFile.UNKNOWN_MTIME;
                try {
                    mtime = Files.getLastModifiedTime(file, java.nio.file.LinkOption.NOFOLLOW_LINKS).toMillis();
                } catch (Throwable t) {
                    mtime = SyncPlanner.LocalFile.UNKNOWN_MTIME;
                }
                String hash = null;
                if (withHash) {
                    try {
                        hash = HashUtil.sha256Hex(file);
                    } catch (Throwable t) {
                        hash = null;
                    }
                }
                out.add(new SyncPlanner.LocalFile(rel, size, hash, mtime));
            } catch (Throwable t) {
                log.warn("failed to inspect local file " + file + ": " + t);
            }
        }
        return out;
    }

    private static Path resolveInstance(AgentConfig config) {
        if (config.instancePath == null || config.instancePath.isEmpty()) {
            return null;
        }
        try {
            Path path = Paths.get(config.instancePath);
            return path.isAbsolute() ? path.normalize() : path.toAbsolutePath().normalize();
        } catch (Throwable t) {
            return null;
        }
    }

    private static Path resolveConfigPath(String args, Path jarDir) {
        if (args != null) {
            String value = args.trim();
            if (value.startsWith("=")) {
                value = value.substring(1).trim();
            }
            if (!value.isEmpty()) {
                return Paths.get(value);
            }
        }
        if (jarDir == null) {
            return Paths.get(DEFAULT_CONFIG_NAME).toAbsolutePath().normalize();
        }
        return jarDir.resolve(DEFAULT_CONFIG_NAME);
    }

    public static Path agentJarDir() {
        try {
            URL location = SyncAgent.class.getProtectionDomain().getCodeSource().getLocation();
            Path path = Paths.get(location.toURI());
            if (Files.isRegularFile(path)) {
                Path parent = path.getParent();
                if (parent != null) {
                    return parent;
                }
            }
            return path;
        } catch (Throwable t) {
            return Paths.get(".").toAbsolutePath().normalize();
        }
    }
}
