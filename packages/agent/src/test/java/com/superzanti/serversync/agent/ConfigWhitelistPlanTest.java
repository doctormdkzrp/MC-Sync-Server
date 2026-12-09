package com.superzanti.serversync.agent;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * config 白名单对规划器的作用（WO-09）。
 *
 * <p>工单原话：「白名单外完全不读不写不删」——所以计划里白名单外的文件
 * 连 SKIP 都不该出现，更不许出现 DELETE。</p>
 */
public class ConfigWhitelistPlanTest {

    private static ManifestFile file(String path, String dir, long size, String sha) {
        ManifestFile f = new ManifestFile();
        f.path = path;
        f.dir = dir;
        f.size = size;
        f.sha256 = sha;
        f.tier = "authoritative";
        f.owner = "both";
        return f;
    }

    private static SyncPlanner.LocalFile local(String path, long size, String sha) {
        return new SyncPlanner.LocalFile(path, size, sha);
    }

    private static DirRule rule(String path) {
        DirRule r = new DirRule();
        r.path = path;
        r.tier = "authoritative";
        r.owner = "both";
        r.mode = "mirror";
        return r;
    }

    @Test
    @DisplayName("白名单外的清单文件不下载")
    void outsideExpectedFilesAreNotDownloaded() {
        List<ManifestFile> expected = Arrays.asList(
            file("config/GregTech/GregTech.cfg", "config", 100, "aaaa"),
            file("config/StorageDrawers.cfg", "config", 50, "bbbb"));
        List<ActionEntry> plan = SyncPlanner.plan(
            "config", expected, new ArrayList<>(), null, null, true,
            Collections.singletonList("GregTech/GregTech.cfg"));

        assertEquals(1, plan.size(), "只该处理白名单内的那个文件: " + plan);
        assertEquals(EAction.DOWNLOAD, plan.get(0).action);
        assertEquals("config/GregTech/GregTech.cfg", plan.get(0).path);
    }

    @Test
    @DisplayName("白名单外的本地多余文件既不删除也不记 skip")
    void outsideLocalExtrasAreLeftAlone() {
        List<SyncPlanner.LocalFile> localFiles = Arrays.asList(
            local("config/GregTech/GregTech.cfg", 100, "old"),
            local("config/Outside.cfg", 10, "cccc"));
        List<ManifestFile> expected = Collections.singletonList(
            file("config/GregTech/GregTech.cfg", "config", 100, "new"));

        List<ActionEntry> plan = SyncPlanner.plan(
            "config", expected, localFiles, null, null, true,
            Collections.singletonList("GregTech/GregTech.cfg"));

        for (ActionEntry entry : plan) {
            if (entry.action == EAction.DELETE) {
                throw new AssertionError("白名单外的文件不许被删: " + entry.path);
            }
            if ("config/Outside.cfg".equals(entry.path)) {
                throw new AssertionError("白名单外的文件不该出现在计划里: " + entry);
            }
        }
        assertEquals(1, plan.size());
        assertEquals(EAction.DOWNLOAD, plan.get(0).action);
    }

    @Test
    @DisplayName("白名单内文件照常覆盖；白名单内但库里没有的本地文件不删除")
    void insideFilesBehaveNormally() {
        List<SyncPlanner.LocalFile> localFiles = Arrays.asList(
            local("config/GregTech/GregTech.cfg", 90, "old"),
            local("config/GregTech/old-only-local.cfg", 10, "dddd"));
        List<ManifestFile> expected = Collections.singletonList(
            file("config/GregTech/GregTech.cfg", "config", 100, "new"));

        List<ActionEntry> plan = SyncPlanner.plan(
            "config", expected, localFiles, null, null, true,
            Collections.singletonList("GregTech/*.cfg"));

        boolean downloaded = false;
        for (ActionEntry entry : plan) {
            if (entry.action == EAction.DELETE) {
                throw new AssertionError("白名单模式下 config 目录一个文件都不许删: " + entry.path);
            }
            if (entry.action == EAction.DOWNLOAD) {
                downloaded = true;
            }
            if ("config/GregTech/old-only-local.cfg".equals(entry.path)) {
                assertEquals(EAction.SKIP, entry.action);
                assertEquals("server-missing", entry.reason);
            }
        }
        assertTrue(downloaded);
        assertEquals(2, plan.size(), "应只有「覆盖一个 + 跳过一条」: " + plan);
    }

    @Test
    @DisplayName("whitelist 为 null 时保持老行为（整目录镜像，多余文件照删）")
    void nullWhitelistKeepsLegacyBehaviour() {
        List<SyncPlanner.LocalFile> localFiles = Collections.singletonList(
            local("config/Outside.cfg", 10, "cccc"));
        List<ManifestFile> expected = new ArrayList<>();

        List<ActionEntry> plan = SyncPlanner.plan(
            "config", expected, localFiles, null, null, true, null);

        assertEquals(1, plan.size());
        assertEquals(EAction.DELETE, plan.get(0).action);
        assertEquals("config/Outside.cfg", plan.get(0).path);
    }

    @Test
    @DisplayName("空白名单 = 不同步任何 config（清单与本地都不动）")
    void emptyWhitelistSyncsNothing() {
        List<ManifestFile> expected = Collections.singletonList(
            file("config/GregTech/GregTech.cfg", "config", 100, "new"));
        List<SyncPlanner.LocalFile> localFiles = Collections.singletonList(
            local("config/Outside.cfg", 10, "cccc"));

        List<ActionEntry> plan = SyncPlanner.plan(
            "config", expected, localFiles, null, null, true, new ArrayList<>());

        assertEquals(0, plan.size(), "空白名单下什么都不该发生: " + plan);
    }

    @Test
    @DisplayName("白名单条目是相对 config 目录的路径（裁前缀后再比）")
    void whitelistPathsAreRelativeToRuleDir() {
        assertEquals("GregTech/GregTech.cfg",
            SyncPlanner.whitelistRel("config", "config/GregTech/GregTech.cfg"));
        assertEquals("x.cfg", SyncPlanner.whitelistRel("config", "config/x.cfg"));
        assertEquals("a/b.jar", SyncPlanner.whitelistRel("mods", "mods/a/b.jar"));
        // 不属于该目录时原样返回（裁不出前缀），不会再被白名单误命中。
        assertEquals("other/mods/a.jar", SyncPlanner.whitelistRel("mods", "other/mods/a.jar"));
    }

    @Test
    @DisplayName("只有 config 规则吃白名单，mods 规则永远整目录镜像")
    void onlyConfigRulesUseWhitelist() {
        Manifest manifest = new Manifest();
        manifest.configWhitelist = Collections.singletonList("GregTech/GregTech.cfg");

        assertSame(manifest.configWhitelist, SyncAgent.configWhitelistFor(rule("config"), manifest));
        assertSame(manifest.configWhitelist, SyncAgent.configWhitelistFor(rule("config/GregTech"), manifest));
        assertNull(SyncAgent.configWhitelistFor(rule("mods"), manifest));
        assertNull(SyncAgent.configWhitelistFor(rule("resourcepacks"), manifest));

        Manifest noField = new Manifest();
        assertNull(SyncAgent.configWhitelistFor(rule("config"), noField));
    }
}
