package com.superzanti.serversync.agent;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * {@link SyncReport} 的分类口径与退出码依据（WO-08）。
 *
 * <p>只测数据：哪些动作算新增、哪些算覆盖、按路径怎么归到 mods/config、失败种类怎么
 * 决定 {@code exitCodeFor} 的判断。真正的 I/O 在 {@code CliSyncExitCodeTest} 里跑。</p>
 */
public class SyncReportTest {

    @Test
    @DisplayName("Downloads are added when the planner said missing, overwritten otherwise")
    void downloadKindFollowsPlannerReason() {
        SyncReport report = new SyncReport();
        report.onDownloaded("mods", "mods/new.jar", "missing");
        report.onDownloaded("mods", "mods/changed.jar", "hash-mismatch");
        report.onDownloaded("mods", "mods/old-size.jar", "size-mismatch");
        report.onDownloaded("mods", "mods/server-wins.jar", "server-wins");

        assertEquals(1, report.count(SyncReport.CATEGORY_MODS, SyncReport.KIND_ADDED));
        assertEquals(3, report.count(SyncReport.CATEGORY_MODS, SyncReport.KIND_OVERWRITTEN));
        assertEquals(0, report.count(SyncReport.CATEGORY_MODS, SyncReport.KIND_DELETED));
    }

    @Test
    @DisplayName("Categories come from the top directory segment only")
    void categoryOfUsesFirstSegment() {
        assertEquals(SyncReport.CATEGORY_MODS, SyncReport.categoryOf("mods"));
        assertEquals(SyncReport.CATEGORY_MODS, SyncReport.categoryOf("mods/"));
        assertEquals(SyncReport.CATEGORY_MODS, SyncReport.categoryOf("mods\\"));
        assertEquals(SyncReport.CATEGORY_CONFIG, SyncReport.categoryOf("config"));
        assertEquals(SyncReport.CATEGORY_CONFIG, SyncReport.categoryOf("config/GregTech"));
        assertEquals(SyncReport.CATEGORY_OTHER, SyncReport.categoryOf("modpack-data/x"));
        assertEquals(SyncReport.CATEGORY_OTHER, SyncReport.categoryOf(null));
        // 「modsx」不是 mods 目录，别被前缀匹配坑了。
        assertEquals(SyncReport.CATEGORY_OTHER, SyncReport.categoryOf("modsx"));
    }

    @Test
    @DisplayName("File deletes go to the deleted bucket and keep the full relative path")
    void deletedKeepsRelativePath() {
        SyncReport report = new SyncReport();
        report.onDeleted("mods", "mods/gtnh-old.jar");

        List<SyncReport.Change> deleted =
            report.changes(SyncReport.CATEGORY_MODS, SyncReport.KIND_DELETED);
        assertEquals(1, deleted.size());
        assertEquals("mods/gtnh-old.jar", deleted.get(0).path);
        assertEquals("gtnh-old.jar", deleted.get(0).displayName());
    }

    @Test
    @DisplayName("Config merges are counted per file and never with a mods path")
    void configMergedIsItsOwnCategory() {
        SyncReport report = new SyncReport();
        report.addConfigMerged("config/GregTech/GregTech.cfg", 12, false);
        report.addConfigMerged("config/new.cfg", 3, true);

        assertEquals(1, report.count(SyncReport.CATEGORY_CONFIG, SyncReport.KIND_OVERWRITTEN));
        assertEquals(1, report.count(SyncReport.CATEGORY_CONFIG, SyncReport.KIND_ADDED));
        assertEquals(0, report.count(SyncReport.CATEGORY_MODS, SyncReport.KIND_OVERWRITTEN));
    }

    @Test
    @DisplayName("Delete failures drive exit code 3; downloads/hashes drive 5; connect drives 4")
    void failureKindsAreDistinguishable() {
        SyncReport report = new SyncReport();
        report.addFailure(SyncReport.FAIL_CONNECT, "", "无法连接 http://127.0.0.1:1");

        assertTrue(report.hasFailure(SyncReport.FAIL_CONNECT));
        assertFalse(report.hasDeleteFailure());
        assertFalse(report.hasTransferFailure());

        report.addFailure(SyncReport.FAIL_DELETE, "mods/locked.jar", "文件被占用");
        assertTrue(report.hasDeleteFailure());

        report.addFailure(SyncReport.FAIL_HASH, "mods/bad.jar", "校验不符");
        assertTrue(report.hasTransferFailure());

        report.addFailure(SyncReport.FAIL_VERSION, "", "服务端版本 139 低于本机 141");
        assertTrue(report.hasFailure(SyncReport.FAIL_VERSION));
    }

    @Test
    @DisplayName("A clean run has no changes, no failures and elapsed time is kept")
    void cleanRunStaysEmpty() {
        SyncReport report = new SyncReport();
        report.manifest(141);
        report.elapsed(2050);
        report.uploaded(3);

        assertFalse(report.hasChanges());
        assertTrue(report.failures().isEmpty());
        assertEquals(141, report.manifestVersion());
        assertEquals(2050, report.elapsedMillis());
        assertEquals(3, report.uploaded());
    }

    @Test
    @DisplayName("Key changes keep the old and new value for the log line")
    void keyChangeRendersTheKeyLine() {
        SyncReport report = new SyncReport();
        report.addKeyChange("config/AppliedEnergistics2/AppliedEnergistics2.cfg",
            "UsageMultiplier", "1.0", "0.5");

        SyncReport.KeyChange change = report.keyChanges().get(0);
        assertEquals("UsageMultiplier: 1.0 -> 0.5", change.toString());
    }

    @Test
    @DisplayName("Hash mismatch detail shows both hashes so a log reader can compare")
    void hashMismatchDetailIsHumanReadable() {
        SyncReport report = new SyncReport();
        report.onHashMismatch("mods", "mods/bad.jar",
            "ce9c188a0000deadbeef", "0a3f0000cafebabe");

        String detail = report.failures().get(0).detail;
        assertTrue(detail.contains("mods/bad.jar"), detail);
        assertTrue(detail.contains("ce9c188a"), detail);
        assertTrue(detail.contains("0a3f0000"), detail);
    }
}
