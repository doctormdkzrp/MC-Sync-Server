package com.superzanti.serversync.agent;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.stream.Stream;

/**
 * 启动前同步的日志与摘要（WO-08）。
 *
 * <p>与 {@link AgentLog} 的区别：那个是给 premain 的滚动日志，行首带 ISO8601 时间戳、
 * 单空格分隔、进程内一直追加；这个是「一次启动前同步一份」的快照，行格式是
 * {@code <级别>␠␠<消息>}（两个空格），不带时间戳，按文件名的时间戳保留最近
 * {@link #KEEP_LOGS} 份——玩家会每天启动很多次，只留一份会丢历史，全部留着会撑爆磁盘。</p>
 *
 * <p>摘要（{@code .mcsync/last-sync.txt}）是覆盖写入的人读版本，启动失败时弹窗里的
 * 「详情」也来自这里，所以字段缺失一律写「无变化」，不要留空行。</p>
 */
public final class RunLogger implements AutoCloseable {

    /** 日志目录（相对实例目录）。 */
    public static final String LOG_DIR = ".mcsync/logs";
    /** 摘要文件（相对实例目录）。 */
    public static final String SUMMARY_FILE = ".mcsync/last-sync.txt";
    /** 退出后只上传的摘要文件（相对实例目录，WO-16）。 */
    public static final String UPLOAD_SUMMARY_FILE = ".mcsync/last-upload.txt";
    /** 保留多少份历史日志。 */
    public static final int KEEP_LOGS = 30;

    private static final String LOG_PREFIX = "sync-";
    private static final String LOG_SUFFIX = ".log";
    private static final String EOL = "\r\n";
    private static final DateTimeFormatter LOG_STAMP =
        DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss", Locale.ROOT);
    private static final DateTimeFormatter HEAD_STAMP =
        DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm", Locale.ROOT);
    /** 摘要里各段的对齐前缀，按工单给的样例。 */
    private static final String PAD_MODS = "mods      ";
    private static final String PAD_CONFIG = "config    ";
    private static final String PAD_CLIENT = "客户端mod  ";
    private static final String PAD_PERSONAL = "个人数据  ";
    /** 明细行缩进，与段名对齐。 */
    private static final String INDENT = "          ";
    /** 退出码前的对齐前缀。 */
    private static final String PAD_EXIT = "退出码       ";

    private final Path logFile;
    private final Path summaryFile;
    private final List<String> lines = new ArrayList<>();
    private boolean closed;

    public RunLogger(Path logFile, Path summaryFile) {
        this.logFile = logFile == null ? null : logFile.toAbsolutePath().normalize();
        this.summaryFile = summaryFile == null ? null : summaryFile.toAbsolutePath().normalize();
    }

    /** {@code <实例>/.mcsync/logs/sync-yyyyMMdd-HHmmss.log}。 */
    public static Path defaultLogFile(Path instance) {
        // 用本地时区：文件名要和玩家看到的启动时间对得上，Instant 直接 format 会抛异常。
        String name = LOG_PREFIX
            + LOG_STAMP.format(Instant.now().atZone(ZoneId.systemDefault())) + LOG_SUFFIX;
        return instance.resolve(LOG_DIR).resolve(name);
    }

    /** {@code <实例>/.mcsync/last-sync.txt}。 */
    public static Path defaultSummaryFile(Path instance) {
        return instance.resolve(SUMMARY_FILE);
    }

    /** {@code <实例>/.mcsync/last-upload.txt}（WO-16：退出后只上传，不覆盖 last-sync.txt）。 */
    public static Path defaultUploadSummaryFile(Path instance) {
        return instance.resolve(UPLOAD_SUMMARY_FILE);
    }

    public Path logFile() {
        return logFile;
    }

    public Path summaryFile() {
        return summaryFile;
    }

    public void info(String message) {
        add("INFO", message);
    }

    public void warn(String message) {
        add("WARN", message);
    }

    public void error(String message) {
        add("ERROR", message);
    }

    /**
     * 把 {@link SyncReport} 摊成日志行：清单版本、mods 增删覆盖（一行一个文件）、
     * config 覆盖文件与键级变更、个人数据上传数、失败项。
     *
     * <p>日志是给自己排查用的，所以比摘要细：摘要只列文件名，这里连分类和原因都带上。</p>
     */
    public void recordReport(SyncReport report, SyncResult result) {
        if (report == null) {
            info("同步结束：没有可用结果");
            return;
        }
        info((report.manifestVersion() <= 0L
                ? "未获取清单版本"
                : "清单版本 " + report.manifestVersion())
            + "，用时 " + String.format(Locale.ROOT, "%.1f", report.elapsedMillis() / 1000.0) + " 秒"
            + (report.isDryRun() ? "（dryRun，未落盘）" : ""));
        recordChanges(report, SyncReport.CATEGORY_MODS, "mods");
        recordChanges(report, SyncReport.CATEGORY_CONFIG, "config");
        int uploaded = report.uploaded();
        int uploadFailed = report.uploadFailed();
        info("个人数据上传 " + uploaded + " 个" + (uploadFailed > 0 ? "，失败 " + uploadFailed + " 个" : ""));
        // 不算失败但要说一声的（例如白名单内、库里没有的本地文件被保留）。
        for (String warning : report.warnings()) {
            warn(warning);
        }
        if (report.failures().isEmpty()) {
            info("失败项：无");
        } else {
            for (SyncReport.Failure failure : report.failures()) {
                error("失败[" + failure.kind + "] "
                    + (failure.detail.isEmpty() ? failure.path : failure.detail));
            }
        }
        if (result != null && result.exitCode != SyncResult.OK) {
            error("退出码 " + result.exitCode
                + (result.message == null || result.message.isEmpty() ? "" : "：" + result.message));
        }
    }

    private void recordChanges(SyncReport report, String category, String label) {
        List<SyncReport.Change> deleted = report.changes(category, SyncReport.KIND_DELETED);
        List<SyncReport.Change> added = report.changes(category, SyncReport.KIND_ADDED);
        List<SyncReport.Change> overwritten = report.changes(category, SyncReport.KIND_OVERWRITTEN);
        info(label + " 删除 " + deleted.size() + " 个，新增 " + added.size() + " 个，覆盖 "
            + overwritten.size() + " 个");
        for (SyncReport.Change change : deleted) {
            info(label + " 删除 " + change.path);
        }
        for (SyncReport.Change change : added) {
            info(label + " 新增 " + change.path);
        }
        for (SyncReport.Change change : overwritten) {
            info(label + " 覆盖 " + change.path
                + (change.detail.isEmpty() ? "" : "（" + change.detail + "）"));
        }
        // 键级变更只属于 config，别在 mods 段重复打一遍。
        if (SyncReport.CATEGORY_CONFIG.equals(category)) {
            for (SyncReport.KeyChange change : report.keyChanges()) {
                // 工单要求的键级行：文件在上、键变更在下，缩进两格。
                info(label + " 覆盖 " + change.file);
                info("  " + change);
            }
        }
    }

    private synchronized void add(String level, String message) {
        if (closed) {
            return;
        }
        lines.add(level + "  " + (message == null ? "" : message));
    }

    public synchronized List<String> lines() {
        return new ArrayList<>(lines);
    }

    /** 退出后只上传在日志里的几行（WO-16）。 */
    public void recordUpload(int uploaded, int failed) {
        if (uploaded > 0) {
            info("退出后上传：" + uploaded + " 个" + (failed > 0 ? "，失败 " + failed + " 个" : ""));
        } else {
            info("退出后上传：无待上传" + (failed > 0 ? "，失败 " + failed + " 个" : ""));
        }
    }

    /** 退出后只上传的摘要正文（WO-16）。 */
    public static String uploadSummaryText(int uploaded, int failed) {
        StringBuilder out = new StringBuilder();
        out.append(HEAD_STAMP.format(Instant.now().atZone(ZoneId.systemDefault())))
            .append("  退出后上传").append(EOL);
        out.append(PAD_PERSONAL);
        if (uploaded > 0) {
            out.append("上传 ").append(uploaded).append(" 个");
        } else {
            out.append("无待上传");
        }
        if (failed > 0) {
            out.append("，失败 ").append(failed).append(" 个");
        }
        out.append(EOL);
        return out.toString();
    }

    /** 写 {@code last-upload.txt}；写失败不抛（与 writeSummary 一致）。 */
    public static void writeUploadSummary(Path file, int uploaded, int failed) {
        if (file == null) {
            return;
        }
        Path target = file.toAbsolutePath().normalize();
        try {
            Path parent = target.getParent();
            if (parent != null) {
                Files.createDirectories(parent);
            }
            Files.writeString(target, uploadSummaryText(uploaded, failed), StandardCharsets.UTF_8,
                StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING,
                StandardOpenOption.WRITE);
        } catch (Throwable ignored) {
            // 摘要写不出来不影响上传结论。
        }
    }

    /**
     * 把本轮收集到的行写成日志文件，然后按文件名时间戳只留最近 {@link #KEEP_LOGS} 份。
     * 写失败不抛（日志不能反过来把同步搞死）。
     */
    public synchronized void flush() {
        if (logFile == null) {
            return;
        }
        try {
            Path parent = logFile.getParent();
            if (parent != null) {
                Files.createDirectories(parent);
            }
            StringBuilder text = new StringBuilder();
            for (String line : lines) {
                text.append(line).append(EOL);
            }
            Files.writeString(logFile, text.toString(), StandardCharsets.UTF_8,
                StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING,
                StandardOpenOption.WRITE);
            pruneLogs();
        } catch (Throwable ignored) {
            // 日志写不出来也得让同步继续。
        }
    }

    /** 文件名就是时间戳（sync-yyyyMMdd-HHmmss.log），按名字倒序保留最近 KEEP_LOGS 份。 */
    private void pruneLogs() {
        Path dir = logFile.getParent();
        if (dir == null) {
            return;
        }
        List<Path> logs = new ArrayList<>();
        try (Stream<Path> children = Files.list(dir)) {
            children.filter(Files::isRegularFile).forEach(path -> {
                String name = path.getFileName() == null ? "" : path.getFileName().toString();
                if (name.startsWith(LOG_PREFIX) && name.endsWith(LOG_SUFFIX)) {
                    logs.add(path);
                }
            });
        } catch (Throwable ignored) {
            return;
        }
        if (logs.size() <= KEEP_LOGS) {
            return;
        }
        logs.sort(Comparator.comparing(path -> path.getFileName().toString()));
        // 从最旧的开始删，直到只剩 KEEP_LOGS 份。
        for (int i = 0; i < logs.size() - KEEP_LOGS; i++) {
            try {
                Files.deleteIfExists(logs.get(i));
            } catch (Throwable ignored) {
                // 删不掉就留着，下次再删。
            }
        }
    }

    /**
     * 覆盖写摘要文件。{@code report} 为 null 时只写一行头部。
     *
     * <p>每个段缺失就是「无变化」：玩家打开这个文件时最想知道的是「这次动了什么」，
     * 一片空白比「无变化」更难读。</p>
     */
    public synchronized void writeSummary(SyncReport report, SyncResult result) {
        if (summaryFile == null) {
            return;
        }
        try {
            Path parent = summaryFile.getParent();
            if (parent != null) {
                Files.createDirectories(parent);
            }
            Files.writeString(summaryFile, summaryText(report, result), StandardCharsets.UTF_8,
                StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING,
                StandardOpenOption.WRITE);
        } catch (Throwable ignored) {
            // 同 flush：摘要写不出来不影响同步结论。
        }
    }

    /** 摘要正文，抽出来是为了让单测直接断言文本，不去碰文件系统。 */
    public static String summaryText(SyncReport report, SyncResult result) {
        StringBuilder out = new StringBuilder();
        long version = report == null ? 0L : report.manifestVersion();
        double seconds = report == null ? 0.0 : report.elapsedMillis() / 1000.0;
        out.append(HEAD_STAMP.format(Instant.now().atZone(ZoneId.systemDefault())));
        if (version <= 0L) {
            // 连清单都没拿到时不能说「同步到版本 0」，那会让人以为是服务端的 0 号版本。
            out.append("  未获取清单版本");
        } else {
            out.append("  同步到版本 ").append(version);
        }
        out.append("，用时 ").append(String.format(Locale.ROOT, "%.1f", seconds)).append(" 秒")
            .append(EOL);
        out.append(summaryMods(report));
        out.append(summaryConfig(report));
        // 「客户端mod」在 agent 侧没有对应概念（清单里没有这个分类），不编数字。
        out.append(PAD_CLIENT).append("无变化").append(EOL);
        int uploaded = report == null ? 0 : report.uploaded();
        int uploadFailed = report == null ? 0 : report.uploadFailed();
        out.append(PAD_PERSONAL).append("上传 ").append(uploaded).append(" 个");
        if (uploadFailed > 0) {
            out.append("，失败 ").append(uploadFailed).append(" 个");
        }
        out.append(EOL);
        if (report != null && !report.failures().isEmpty()) {
            out.append("失败项").append(EOL);
            for (SyncReport.Failure failure : report.failures()) {
                out.append(INDENT).append(failure.detail.isEmpty() ? failure.path : failure.detail)
                    .append(EOL);
            }
        }
        if (result != null && result.exitCode != SyncResult.OK) {
            out.append(PAD_EXIT).append(result.exitCode)
                .append("：").append(exitDescription(result))
                .append(EOL);
        }
        return out.toString();
    }

    /**
     * 退出码的固定描述（WO-14）。
     *
     * <p>以前直接用 {@code result.message}，命令行 {@code sync} 正常走完时那是 {@code sync done}，
     * 于是「退出码 3：sync done」自相矛盾——3 明明是删 mod 失败。改按退出码取固定说法，
     * 没列出的一律回退到 {@code message}（保持原行为）。</p>
     */
    static String exitDescription(SyncResult result) {
        if (result == null) {
            return "";
        }
        switch (result.exitCode) {
            case SyncResult.CONFIG_ERROR:
                return "配置或参数错误";
            case SyncResult.EXIT_MODS_DELETE_FAILED:
                return "mods 删除失败，游戏会因重复 mod 起不来";
            case SyncResult.EXIT_CONNECT_FAILED:
                return "连不上同步服务";
            case SyncResult.EXIT_TRANSFER_FAILED:
                return "下载或校验失败";
            case SyncResult.EXIT_SERVER_STALE:
                return "服务端版本落后于本机";
            default:
                return result.message == null ? "" : result.message;
        }
    }

    /**
     * 某分类下的失败条数（WO-14）。
     *
     * <p>{@link SyncReport.Failure} 没有分类字段，按路径前缀判断：{@code mods/} 开头算 mods，
     * {@code config/} 开头算 config；路径为空或落在别处（连不上、服务端版本落后）两边都不算，
     * 免得把「连不上服务端」写成「mods 未完成」。</p>
     */
    static int failureCount(SyncReport report, String category) {
        if (report == null) {
            return 0;
        }
        int count = 0;
        for (SyncReport.Failure failure : report.failures()) {
            if (failure.path.isEmpty()) {
                continue;
            }
            if (category.equals(SyncReport.categoryOf(failure.path))) {
                count++;
            }
        }
        return count;
    }

    private static String summaryMods(SyncReport report) {
        StringBuilder out = new StringBuilder();
        int deleted = report == null ? 0 : report.count(SyncReport.CATEGORY_MODS, SyncReport.KIND_DELETED);
        int added = report == null ? 0 : report.count(SyncReport.CATEGORY_MODS, SyncReport.KIND_ADDED);
        int overwritten = report == null
            ? 0 : report.count(SyncReport.CATEGORY_MODS, SyncReport.KIND_OVERWRITTEN);
        int failed = failureCount(report, SyncReport.CATEGORY_MODS);
        out.append(PAD_MODS);
        if (failed > 0) {
            // 删不掉的 jar 三个计数都是 0，写「无变化」会和下面的失败项打架（WO-14）。
            out.append("未完成（").append(failed).append(" 项失败）").append(EOL);
        } else if (deleted == 0 && added == 0 && overwritten == 0) {
            out.append("无变化").append(EOL);
            return out.toString();
        } else {
            out.append("删除 ").append(deleted).append(" 个，新增 ").append(added).append(" 个");
            if (overwritten > 0) {
                out.append("，覆盖 ").append(overwritten).append(" 个");
            }
            out.append(EOL);
        }
        if (report == null) {
            return out.toString();
        }
        for (SyncReport.Change change : report.changes(SyncReport.CATEGORY_MODS, SyncReport.KIND_DELETED)) {
            out.append(INDENT).append("- ").append(change.displayName()).append(EOL);
        }
        for (SyncReport.Change change : report.changes(SyncReport.CATEGORY_MODS, SyncReport.KIND_ADDED)) {
            out.append(INDENT).append("+ ").append(change.displayName()).append(EOL);
        }
        for (SyncReport.Change change
            : report.changes(SyncReport.CATEGORY_MODS, SyncReport.KIND_OVERWRITTEN)) {
            out.append(INDENT).append("~ ").append(change.displayName()).append(EOL);
        }
        return out.toString();
    }

    private static String summaryConfig(SyncReport report) {
        StringBuilder out = new StringBuilder();
        int files = report == null ? 0 : report.changes(SyncReport.CATEGORY_CONFIG, null).size();
        int keys = report == null ? 0 : report.keyChanges().size();
        int failed = failureCount(report, SyncReport.CATEGORY_CONFIG);
        out.append(PAD_CONFIG);
        if (failed > 0) {
            // 同 mods：有失败就别写「无变化」（WO-14）。
            out.append("未完成（").append(failed).append(" 项失败）").append(EOL);
        } else if (files == 0 && keys == 0) {
            out.append("无变化").append(EOL);
            return out.toString();
        } else {
            out.append("覆盖 ").append(files).append(" 个文件，改写 ").append(keys).append(" 个配置项").append(EOL);
        }
        if (report == null) {
            return out.toString();
        }
        for (SyncReport.KeyChange change : report.keyChanges()) {
            String file = change.file;
            int slash = file.lastIndexOf('/');
            String name = slash >= 0 ? file.substring(slash + 1) : file;
            out.append(INDENT).append(name).append("  ").append(change).append(EOL);
        }
        // 只覆盖了整文件、没有键级明细时也得说清是哪个文件。
        if (keys == 0) {
            for (SyncReport.Change change : report.changes(SyncReport.CATEGORY_CONFIG, null)) {
                out.append(INDENT).append(change.displayName()).append(EOL);
            }
        }
        return out.toString();
    }

    @Override
    public synchronized void close() {
        if (closed) {
            return;
        }
        flush();
        closed = true;
    }
}
