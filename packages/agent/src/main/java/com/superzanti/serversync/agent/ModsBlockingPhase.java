package com.superzanti.serversync.agent;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * mods 阻塞阶段：在 premain 里、游戏主类加载之前，把 {@code mods} 目录对齐完。
 *
 * <p>为什么只有 mods 需要阻塞：mod jar 是游戏启动时一次性加载的。其它目录（config、
 * resourcepacks、journeymap…）晚几秒对齐最多是「这次进游戏看不到新皮肤」，而 mods 晚一步
 * 就是「带着旧 jar 进服，版本对不上直接崩」。所以这一段与游戏启动串行，其余全部交给后台。</p>
 *
 * <p>顺序是定死的：<b>同一轮里先做完所有删除，再做所有下载</b>。倒过来会出现「新版已落地、
 * 旧版还留着」的中间态，两个同名 mod 同时存在等于必崩。</p>
 *
 * <p>删不掉（被游戏/启动器/杀软占着）时不做猜测：记进 {@code blocked}，由
 * {@link #decideExit} 决定是否按 fail-closed 拦下启动。</p>
 */
public final class ModsBlockingPhase {
    /** 只有这个目录参与阻塞阶段。 */
    static final String MODS_DIR = "mods";

    /** 造 {@link SyncRunner} 的工厂，单测用它注入「删除必然失败」的实现。 */
    interface RunnerFactory {
        SyncRunner create(AgentConfig config, AgentLog log, SyncHttp http, Path instance, long deadlineNanos);
    }

    private static volatile RunnerFactory runnerFactory = SyncRunner::new;

    static void setRunnerFactory(RunnerFactory factory) {
        runnerFactory = factory == null ? SyncRunner::new : factory;
    }

    /** 阻塞阶段的执行结果。 */
    public static final class Result {
        /** false = 这个阶段压根没跑（开关关着、准备阶段失败）。 */
        public boolean executed;
        /** 重试后仍然删不掉的文件（rel path），按发现顺序。 */
        public final List<String> blocked = new ArrayList<>();
        /** 已经完全对齐、后台不必再扫的 mods 规则 path。 */
        public final Set<String> completedRules = new LinkedHashSet<>();
        public int deleted;
        public int downloaded;
        public int failed;
        public int remaining;
        public long waitedMillis;
        public boolean timedOut;

        public boolean shouldFailClosed(AgentConfig config) {
            return config != null && config.modsBlockingFailClosed && !blocked.isEmpty();
        }
    }

    private ModsBlockingPhase() {
    }

    /**
     * 跑一轮阻塞阶段。不抛异常：任何意外都退化成「什么也没做」，让调用方照常启动游戏。
     */
    public static Result run(AgentConfig config, AgentLog log, SyncPreparation prep) {
        Result result = new Result();
        if (config == null || log == null || prep == null || !prep.ok()) {
            return result;
        }
        result.executed = true;
        long startedNanos = System.nanoTime();
        long budgetSeconds = Math.max(0, config.modsBlockingSeconds);
        long deadlineNanos = startedNanos + budgetSeconds * 1_000_000_000L;
        SyncRunner runner;
        try {
            runner = runnerFactory.create(config, log, prep.http, prep.instance, deadlineNanos);
        } catch (Throwable t) {
            log.warn("mods blocking phase skipped: cannot create runner: " + t);
            result.executed = false;
            return result;
        }

        try {
            // (0) 上一轮退出时上传失败的 union 文件，和 pendingDeletes 同一优先级最先补传：
            //     此刻玩家还没进游戏，欠的账先还。失败只 WARN 并保留，不拦启动。
            if (prep.session != null) {
                Submitter.retryPending(prep.session, prep.state, prep.stateStore, log);
            }

            // (1) 上一轮没删掉的文件最先重试。此刻游戏还没起，句柄最可能已经释放了。
            List<String> pending = prep.state.pendingDeletes == null
                ? new ArrayList<>() : new ArrayList<>(prep.state.pendingDeletes);
            for (String rel : pending) {
                if (isTimedOut(startedNanos, budgetSeconds)) {
                    result.timedOut = true;
                    break;
                }
                runner.deletePending(rel);
            }

            // (2) 收集 mods 的 authoritative+mirror 规则，删除与下载分成两批。
            List<RuleWork> works = new ArrayList<>();
            for (DirRule rule : prep.manifest.dirs) {
                if (rule == null || !MODS_DIR.equals(rule.path) || !rule.isAuthoritativeMirror()) {
                    continue;
                }
                if (isTimedOut(startedNanos, budgetSeconds)) {
                    result.timedOut = true;
                    break;
                }
                RuleWork work = collect(rule, config, log, prep);
                if (work != null) {
                    works.add(work);
                }
            }

            int planned = 0;
            for (RuleWork work : works) {
                planned += work.deletes.size() + work.downloads.size();
            }

            // (3) 先删——顺序不能反，见类注释。
            int deletedBefore = runner.getDeleted();
            int downloadedBefore = runner.getDownloaded();
            int failedBefore = runner.getFailed();
            for (RuleWork work : works) {
                if (runner.isBudgetExceeded()) {
                    break;
                }
                runner.execute(work.deletes);
            }
            // (4) 再下。被 blocked 的路径由 SyncRunner 自己跳过（旧 jar 删不掉就别覆盖）。
            //     更要紧的是：删除阶段已经出现阻塞、按 fail-closed 这局游戏根本不进，
            //     整段下载就都不做——下下来的新版会和删不掉的旧 jar 并排放着，
            //     正好是「同 modid 两份 jar」的必崩状态（2026-11-25 事故的原样）。
            result.blocked.addAll(runner.getBlocked());
            if (result.shouldFailClosed(config)) {
                log.warn("skipping mods downloads: fail-closed will stop the launch");
            } else {
                for (RuleWork work : works) {
                    if (runner.isBudgetExceeded()) {
                        break;
                    }
                    runner.execute(work.downloads);
                }
            }
            // (5) 空目录收拾掉：mods 下删空的子目录留着很难看，也让下次扫描白跑。
            for (RuleWork work : works) {
                if (runner.isBudgetExceeded()) {
                    break;
                }
                runner.cleanupEmptyDirs(work.dirRoot);
            }

            int mainDeleted = runner.getDeleted() - deletedBefore;
            int mainDownloaded = runner.getDownloaded() - downloadedBefore;
            int mainFailed = runner.getFailed() - failedBefore;
            boolean timedOut = result.timedOut || runner.isBudgetExceeded();
            result.timedOut = timedOut;
            result.deleted = runner.getDeleted();
            result.downloaded = runner.getDownloaded();
            result.failed = runner.getFailed();
            result.remaining = timedOut
                ? Math.max(0, planned - (mainDeleted + mainDownloaded + mainFailed))
                : 0;
            if (!timedOut && result.blocked.isEmpty()) {
                for (RuleWork work : works) {
                    result.completedRules.add(work.rule.path);
                }
            }

            // 删除结果落盘：删掉的从 pendingDeletes 里摘掉，删不掉的留在里面等下次启动。
            if (!config.dryRun) {
                List<String> merged = runner.mergePending(pending);
                prep.state.pendingDeletes = merged;
                prep.stateStore.write(prep.state);
            }
            result.waitedMillis = (System.nanoTime() - startedNanos) / 1_000_000L;
            logSummary(log, result);
            return result;
        } catch (Throwable t) {
            // 阻塞阶段绝不能把 premain 弄挂：记一行，按「什么也没做」处理。
            log.error("mods blocking phase failed: " + t);
            result.executed = false;
            result.waitedMillis = (System.nanoTime() - startedNanos) / 1_000_000L;
            return result;
        }
    }

    /**
     * 按工单把「是否拦下启动」算成一个退出码，并把该说的话说清楚（日志 + 控制台）。
     *
     * <p>这个方法只做决定、不退出——真正的 {@code System.exit} 由调用方通过
     * {@link ExitHandler} 执行，单测才能验证「决定」而不被杀进程。</p>
     *
     * @return {@code 0} 放行；{@link SyncResult#MODS_BLOCKED} 表示拦下启动
     */
    static int decideExit(AgentConfig config, AgentLog log, Result result) {
        if (result == null || !result.executed || result.blocked.isEmpty()) {
            return SyncResult.OK;
        }
        String first = result.blocked.get(0);
        if (config == null || !config.modsBlockingFailClosed) {
            // 回退口径：只警告、排队到下次启动、照常进游戏（0.5.0 之前的行为）。
            log.warn("mods sync blocked: " + first
                + "; modsBlockingFailClosed=false, game will start and the delete is queued as pendingDelete");
            String note = "[gtnh-sync-agent] " + first
                + " 正被其它进程占用，本次跳过该文件，下次启动会重试。";
            log.warn(note);
            System.out.println(note);
            return SyncResult.OK;
        }
        log.error("mods sync blocked: " + first + "; exiting with code " + SyncResult.MODS_BLOCKED);
        String hint = "[gtnh-sync-agent] " + first
            + " 正被其它进程占用，游戏无法安全启动。请关闭游戏、启动器或占用该文件的程序后重试。";
        log.error(hint);
        System.out.println(hint);
        return SyncResult.MODS_BLOCKED;
    }

    private static RuleWork collect(DirRule rule, AgentConfig config, AgentLog log, SyncPreparation prep) {
        String localName = SyncAgent.localRoot(rule);
        if (localName == null || localName.isEmpty()) {
            log.warn("mods: rule with empty local path, skipped");
            return null;
        }
        Path dirRoot = SafePaths.resolveWithin(prep.instance, localName);
        if (dirRoot == null) {
            log.warn("mods: unsafe local path, skipped: " + localName);
            return null;
        }
        List<SyncPlanner.LocalFile> localFiles = SyncAgent.listLocalFiles(prep.instance, dirRoot, prep.full, log);
        List<ActionEntry> plan = SyncPlanner.plan(rule.path, prep.manifest.files, localFiles,
            config.ignoreGlobs, config.keepGlobs, prep.full);
        RuleWork work = new RuleWork(rule, dirRoot);
        for (ActionEntry entry : plan) {
            if (entry.action == EAction.DELETE) {
                work.deletes.add(entry);
            } else if (entry.action == EAction.DOWNLOAD) {
                work.downloads.add(entry);
            }
        }
        return work;
    }

    /** 按需求文档 §2.5 的格式打一行汇总。 */
    private static void logSummary(AgentLog log, Result result) {
        if (result.timedOut) {
            log.warn(String.format(Locale.ROOT,
                "mods sync (blocking) timeout after %ds: deleted=%d downloaded=%d remaining=%d, handing over to background",
                result.waitedMillis / 1000L, result.deleted, result.downloaded, result.remaining));
            return;
        }
        log.info(String.format(Locale.ROOT,
            "mods sync (blocking) done: deleted=%d downloaded=%d failed=%d waited=%.1fs",
            result.deleted, result.downloaded, result.failed,
            result.waitedMillis / 1000.0));
    }

    private static boolean isTimedOut(long startedNanos, long budgetSeconds) {
        if (budgetSeconds <= 0) {
            return false;
        }
        return (System.nanoTime() - startedNanos) / 1_000_000_000L >= budgetSeconds;
    }

    private static final class RuleWork {
        final DirRule rule;
        final Path dirRoot;
        final List<ActionEntry> deletes = new ArrayList<>();
        final List<ActionEntry> downloads = new ArrayList<>();

        RuleWork(DirRule rule, Path dirRoot) {
            this.rule = rule;
            this.dirRoot = dirRoot;
        }
    }
}
