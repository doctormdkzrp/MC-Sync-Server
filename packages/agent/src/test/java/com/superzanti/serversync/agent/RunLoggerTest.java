package com.superzanti.serversync.agent;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Instant;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 启动前同步的日志与摘要格式（WO-08 验收第 2、3、6 条）。
 *
 * <p>格式是给玩家看的，不是给人调试的：行首是 {@code INFO␠␠...}（两个空格、无时间戳、
 * CRLF 换行、UTF-8 无 BOM），摘要每段缺数据都要写「无变化」而不是留空。</p>
 */
public class RunLoggerTest {

    private static SyncReport reportWith(long version, long elapsedMillis) {
        SyncReport report = new SyncReport();
        report.manifest(version);
        report.elapsed(elapsedMillis);
        report.dryRun(false);
        return report;
    }

    @Test
    @DisplayName("Log lines are LEVEL + two spaces + message, CRLF and no BOM")
    void logLinesUseTwoSpaces(@TempDir Path dir) throws Exception {
        Path logFile = dir.resolve("sync-20261209-193200.log");
        RunLogger logger = new RunLogger(logFile, dir.resolve("last-sync.txt"));
        logger.info("清单版本 141");
        logger.warn("跳过链接目标");
        logger.error("无法删除 mods/x.jar");
        logger.close();

        byte[] bytes = Files.readAllBytes(logFile);
        assertFalse(bytes.length >= 3 && bytes[0] == (byte) 0xEF && bytes[1] == (byte) 0xBB,
            "UTF-8 不该带 BOM");
        String text = new String(bytes, StandardCharsets.UTF_8);
        assertTrue(text.contains("INFO  清单版本 141\r\n"), text);
        assertTrue(text.contains("WARN  跳过链接目标\r\n"), text);
        assertTrue(text.contains("ERROR  无法删除 mods/x.jar\r\n"), text);
        assertFalse(text.contains("  INFO"), "级别不能被缩进");
    }

    @Test
    @DisplayName("Summary header carries version and elapsed seconds")
    void summaryHeader(@TempDir Path dir) {
        SyncReport report = reportWith(141, 2340);
        String text = RunLogger.summaryText(report, SyncResult.of(SyncResult.OK, "ok"));
        assertTrue(text.contains("同步到版本 141"), text);
        assertTrue(text.contains("用时 2.3 秒"), text);
    }

    @Test
    @DisplayName("An unchanged run writes 无变化 for mods/config/client and 上传 0 个")
    void unchangedSummaryUsesNoChange(@TempDir Path dir) {
        SyncReport report = reportWith(141, 300);
        String text = RunLogger.summaryText(report, SyncResult.of(SyncResult.OK, "ok"));

        assertTrue(text.contains("mods      无变化"), text);
        assertTrue(text.contains("config    无变化"), text);
        assertTrue(text.contains("客户端mod  无变化"), text);
        assertTrue(text.contains("个人数据  上传 0 个"), text);
        assertFalse(text.contains("失败项"), "没失败就不该有失败段：" + text);
        assertFalse(text.contains("退出码"), "退出码 0 不写：" + text);
    }

    @Test
    @DisplayName("A mods change lists counts above and one file name per line")
    void modsSummaryListsFiles(@TempDir Path dir) {
        SyncReport report = reportWith(141, 2100);
        report.onDeleted("mods", "mods/gtit-v1.8.59-master.3.jar");
        report.onDownloaded("mods", "mods/gtit-v2.1.41-port-v2-1-41.4.jar", "missing");
        report.onDownloaded("mods", "mods/changed.jar", "hash-mismatch");

        String text = RunLogger.summaryText(report, SyncResult.of(SyncResult.OK, "ok"));
        assertTrue(text.contains("mods      删除 1 个，新增 1 个，覆盖 1 个"), text);
        assertTrue(text.contains("          - gtit-v1.8.59-master.3.jar"), text);
        assertTrue(text.contains("          + gtit-v2.1.41-port-v2-1-41.4.jar"), text);
        assertTrue(text.contains("          ~ changed.jar"), text);
    }

    @Test
    @DisplayName("Config section shows file plus 键: 旧值 -> 新值")
    void configSummaryShowsKeyChanges(@TempDir Path dir) {
        SyncReport report = reportWith(141, 1000);
        report.addConfigMerged("config/AppliedEnergistics2/AppliedEnergistics2.cfg", 2, false);
        report.addConfigMerged("config/StorageDrawers.cfg", 1, false);
        report.addKeyChange("config/AppliedEnergistics2/AppliedEnergistics2.cfg",
            "UsageMultiplier", "1.0", "0.5");
        report.addKeyChange("config/StorageDrawers.cfg", "baseStorage", "1024", "8192");

        String text = RunLogger.summaryText(report, SyncResult.of(SyncResult.OK, "ok"));
        assertTrue(text.contains("config    覆盖 2 个文件，改写 2 个配置项"), text);
        assertTrue(text.contains("AppliedEnergistics2.cfg  UsageMultiplier: 1.0 -> 0.5"), text);
        assertTrue(text.contains("StorageDrawers.cfg  baseStorage: 1024 -> 8192"), text);
    }

    @Test
    @DisplayName("Failures and non-zero exit codes are listed at the end of the summary")
    void summaryListsFailuresAndExitCode(@TempDir Path dir) {
        SyncReport report = reportWith(141, 400);
        report.addFailure(SyncReport.FAIL_DELETE, "mods/locked.jar",
            "mods/locked.jar 无法删除：文件被占用");
        String text = RunLogger.summaryText(report,
            SyncResult.of(SyncResult.EXIT_MODS_DELETE_FAILED, "有文件删不掉"));

        assertTrue(text.contains("失败项"), text);
        assertTrue(text.contains("mods/locked.jar 无法删除：文件被占用"), text);
        assertTrue(text.contains("退出码       3"), text);
    }

    @Test
    @DisplayName("Exit code line uses a fixed description instead of result.message (WO-14)")
    void exitCodeUsesFixedDescription(@TempDir Path dir) {
        SyncReport report = reportWith(141, 400);
        String text = RunLogger.summaryText(report,
            SyncResult.of(SyncResult.EXIT_MODS_DELETE_FAILED, "sync done"));

        assertTrue(text.contains("退出码       3：mods 删除失败，游戏会因重复 mod 起不来"), text);
        assertFalse(text.contains("sync done"), "不能把 CLI 的 message 写进退出码行：" + text);
    }

    @Test
    @DisplayName("Every known exit code has its own description; unknown codes fall back to message")
    void exitCodeDescriptions() {
        assertEquals("配置或参数错误",
            RunLogger.exitDescription(SyncResult.of(SyncResult.CONFIG_ERROR, "x")));
        assertEquals("mods 删除失败，游戏会因重复 mod 起不来",
            RunLogger.exitDescription(SyncResult.of(SyncResult.EXIT_MODS_DELETE_FAILED, "x")));
        assertEquals("连不上同步服务",
            RunLogger.exitDescription(SyncResult.of(SyncResult.EXIT_CONNECT_FAILED, "x")));
        assertEquals("下载或校验失败",
            RunLogger.exitDescription(SyncResult.of(SyncResult.EXIT_TRANSFER_FAILED, "x")));
        assertEquals("服务端版本落后于本机",
            RunLogger.exitDescription(SyncResult.of(SyncResult.EXIT_SERVER_STALE, "x")));
        assertEquals("自定义消息", RunLogger.exitDescription(SyncResult.of(9, "自定义消息")));
    }

    @Test
    @DisplayName("A mods delete failure writes 未完成（1 项失败）instead of 无变化 (WO-14)")
    void modsFailureReplacesNoChange(@TempDir Path dir) {
        SyncReport report = reportWith(141, 400);
        report.addFailure(SyncReport.FAIL_DELETE, "mods/b.jar", "mods/b.jar 无法删除：文件被占用");

        String text = RunLogger.summaryText(report,
            SyncResult.of(SyncResult.EXIT_MODS_DELETE_FAILED, "有文件删不掉"));
        assertTrue(text.contains("mods      未完成（1 项失败）"), text);
        assertFalse(text.contains("mods      无变化"), "有失败就不能说无变化：" + text);
        // 失败项明细照旧在末尾列出。
        assertTrue(text.contains("mods/b.jar 无法删除：文件被占用"), text);
    }

    @Test
    @DisplayName("A config failure writes 未完成（1 项失败）on the config line (WO-14)")
    void configFailureReplacesNoChange(@TempDir Path dir) {
        SyncReport report = reportWith(141, 400);
        report.addFailure(SyncReport.FAIL_DOWNLOAD, "config/GregTech.cfg",
            "config/GregTech.cfg 下载失败，未合并配置项");

        String text = RunLogger.summaryText(report,
            SyncResult.of(SyncResult.EXIT_TRANSFER_FAILED, "有文件下不下来"));
        assertTrue(text.contains("config    未完成（1 项失败）"), text);
        assertFalse(text.contains("config    无变化"), text);
    }

    @Test
    @DisplayName("A connection failure (no path) must not be counted as a mods failure")
    void connectFailureIsNotAttributedToMods(@TempDir Path dir) {
        SyncReport report = reportWith(0, 1200);
        report.addFailure(SyncReport.FAIL_CONNECT, "", "未获取清单（无法连接服务端）：refused");

        String text = RunLogger.summaryText(report,
            SyncResult.of(SyncResult.EXIT_CONNECT_FAILED, "cannot reach server"));
        assertTrue(text.contains("mods      无变化"), text);
        assertTrue(text.contains("config    无变化"), text);
        assertTrue(text.contains("退出码       4：连不上同步服务"), text);
    }

    @Test
    @DisplayName("recordReport writes counts plus one line per changed file")
    void recordReportSpellsOutCounts(@TempDir Path dir) {
        SyncReport report = reportWith(141, 1500);
        report.onDeleted("mods", "mods/old.jar");
        report.onDownloaded("mods", "mods/new.jar", "missing");
        report.addConfigMerged("config/GregTech.cfg", 4, false);
        report.addKeyChange("config/GregTech.cfg", "UsageMultiplier", "1.0", "0.5");
        report.addFailure(SyncReport.FAIL_HASH, "mods/bad.jar", "校验不符");

        RunLogger logger = new RunLogger(dir.resolve("sync-x.log"), dir.resolve("last-sync.txt"));
        logger.recordReport(report, SyncResult.done(1, 1, 1, 141, "default"));
        List<String> lines = logger.lines();
        logger.close();

        assertTrue(lines.contains("INFO  mods 删除 1 个，新增 1 个，覆盖 0 个"), lines.toString());
        assertTrue(lines.contains("INFO  mods 删除 mods/old.jar"), lines.toString());
        assertTrue(lines.contains("INFO  mods 新增 mods/new.jar"), lines.toString());
        assertTrue(lines.contains("INFO  config 覆盖 config/GregTech.cfg"), lines.toString());
        assertTrue(lines.contains("INFO    UsageMultiplier: 1.0 -> 0.5"), lines.toString());
        assertTrue(lines.contains("ERROR  失败[hash] 校验不符"), lines.toString());
    }

    @Test
    @DisplayName("Only the newest 30 sync-*.log files are kept")
    void prunesOldLogs(@TempDir Path dir) throws Exception {
        Path logs = dir.resolve(".mcsync").resolve("logs");
        Files.createDirectories(logs);
        for (int i = 0; i < 40; i++) {
            String name = String.format("sync-20260101-%06d.log", i);
            Files.writeString(logs.resolve(name), "old");
            Files.setLastModifiedTime(logs.resolve(name), FileTime.from(Instant.now()));
        }
        Path current = logs.resolve("sync-20261209-193200.log");
        RunLogger logger = new RunLogger(current, dir.resolve(".mcsync/last-sync.txt"));
        logger.info("本轮");
        logger.close();

        long kept;
        try (var stream = Files.list(logs)) {
            kept = stream.filter(Files::isRegularFile).count();
        }
        assertEquals(RunLogger.KEEP_LOGS, kept, "日志要压到 30 份");
        assertTrue(Files.isRegularFile(current), "本轮日志必须保留");
    }

    @Test
    @DisplayName("writeSummary overwrites instead of appending")
    void summaryIsOverwritten(@TempDir Path dir) throws Exception {
        Path summary = dir.resolve(".mcsync/last-sync.txt");
        RunLogger first = new RunLogger(dir.resolve("a.log"), summary);
        first.info("x");
        first.writeSummary(reportWith(100, 100), SyncResult.of(SyncResult.OK, "ok"));
        first.close();

        RunLogger second = new RunLogger(dir.resolve("b.log"), summary);
        second.writeSummary(reportWith(141, 200), SyncResult.of(SyncResult.OK, "ok"));
        second.close();

        String text = Files.readString(summary, StandardCharsets.UTF_8);
        assertTrue(text.contains("同步到版本 141"), text);
        assertFalse(text.contains("同步到版本 100"), "摘要只留最后一次：" + text);
    }
}
