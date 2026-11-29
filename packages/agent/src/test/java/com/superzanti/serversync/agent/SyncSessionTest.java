package com.superzanti.serversync.agent;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.List;
import java.util.Set;
import java.util.TreeSet;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

public class SyncSessionTest {

    private static Path write(Path file, String content) throws Exception {
        Files.createDirectories(file.getParent());
        Files.write(file, content.getBytes(StandardCharsets.UTF_8));
        Files.setLastModifiedTime(file, FileTime.fromMillis(System.currentTimeMillis() - 10_000L));
        return file;
    }

    @Test
    @DisplayName("Collects options.txt plus changed, new and empty union files only")
    void collectsChangedAndNewFiles(@TempDir Path instance) throws Exception {
        Path options = write(instance.resolve("options.txt"), "key_attack:key.mouse.left\nfov:0.5\n");
        Path union = instance.resolve("journeymap");
        Path unchanged = write(union.resolve("unchanged.png"), "same");
        Path changed = write(union.resolve("changed.png"), "new-content");
        Path added = write(union.resolve("new.png"), "brand-new");
        Files.createDirectories(union);
        // 空文件也要交：0 字节是合法内容（占位、被清空的配置），以前被当成"没写完"跳过，
        // 结果服务端永远收不到、本地也永远不同步。
        Files.write(union.resolve("empty.png"), new byte[0]);
        Files.setLastModifiedTime(union.resolve("empty.png"),
            FileTime.fromMillis(System.currentTimeMillis() - 10_000L));

        SyncSession session = new SyncSession(new AgentConfig(), null, null, instance, "Fgod");
        session.keyRules.add(rule("options.txt", "line-union"));
        session.unionRules.add(rule("journeymap", "union"));
        // Pretend the round started a minute ago: the backdated files above then
        // count as "written during this round".
        session.startedAtMillis = System.currentTimeMillis() - 60_000L;
        session.baseline.put("journeymap/unchanged.png", HashUtil.sha256Hex(unchanged));
        session.baseline.put("journeymap/changed.png", HashUtil.sha256Hex("old-content".getBytes(StandardCharsets.UTF_8)));

        List<TarGzWriter.Entry> entries = SyncSession.collectSubmissions(session);
        Set<String> names = new TreeSet<>();
        for (TarGzWriter.Entry entry : entries) {
            names.add(entry.name);
        }

        Set<String> expected = new TreeSet<>();
        expected.add("options.txt");
        expected.add("journeymap/changed.png");
        expected.add("journeymap/new.png");
        expected.add("journeymap/empty.png");
        assertEquals(expected, names);
        assertTrue(Files.isRegularFile(options));
    }

    @Test
    @DisplayName("Server-owned paths are not re-uploaded from a stale local copy")
    void staleLocalCopyWithServerOwningPathIsSkipped(@TempDir Path instance) throws Exception {
        Path union = instance.resolve("journeymap");
        Path stale = write(union.resolve("stale.png"), "older-than-this-round");
        Path localOnly = write(union.resolve("local-only.png"), "never-on-server");

        SyncSession session = new SyncSession(new AgentConfig(), null, null, instance, "Fgod");
        session.unionRules.add(rule("journeymap", "union"));
        // Server owns stale.png with a different hash; local file predates this round.
        session.baseline.put("journeymap/stale.png", HashUtil.sha256Hex("server-content".getBytes(StandardCharsets.UTF_8)));

        Set<String> names = names(SyncSession.collectSubmissions(session));
        Set<String> expected = new TreeSet<>();
        expected.add("journeymap/local-only.png");
        assertEquals(expected, names);
        assertTrue(Files.isRegularFile(stale));
    }

    @Test
    @DisplayName("A recently written union file is waited for and then collected, not dropped")
    void waitsForRecentlyWrittenFileThenCollectsIt(@TempDir Path instance) throws Exception {
        Path union = instance.resolve("journeymap");
        Files.createDirectories(union);
        Path recent = union.resolve("recent.png");
        // 刚写完、mtime 就是「现在」：老实现 2 秒窗口内直接丢掉，Journeymap 退出时
        // flush 出来的地图分片/路点正是这样被吞的。新实现等它落定后照常收。
        Files.write(recent, "busy".getBytes(StandardCharsets.UTF_8));
        Files.setLastModifiedTime(recent,
            FileTime.fromMillis(System.currentTimeMillis() - 500L));
        long budget = SyncSession.settleBudgetMillis;
        long poll = SyncSession.settlePollMillis;
        SyncSession.settleBudgetMillis = 1_500L;
        SyncSession.settlePollMillis = 50L;
        try {
            SyncSession session = new SyncSession(new AgentConfig(), null, null, instance, "Fgod");
            session.unionRules.add(rule("journeymap", "union"));

            assertEquals(new TreeSet<>(Set.of("journeymap/recent.png")),
                names(SyncSession.collectSubmissions(session)));
            assertTrue(Files.isRegularFile(recent));
        } finally {
            SyncSession.settleBudgetMillis = budget;
            SyncSession.settlePollMillis = poll;
        }
    }

    @Test
    @DisplayName("A union file that never stops changing is skipped and named in the log")
    void namesFilesStillBeingWritten(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        Path union = instance.resolve("journeymap");
        Files.createDirectories(union);
        Path busy = union.resolve("busy.png");
        Files.write(busy, "start".getBytes(StandardCharsets.UTF_8));

        AgentLog log = new AgentLog(logDir.resolve("agent.log"));
        java.util.concurrent.atomic.AtomicBoolean stop = new java.util.concurrent.atomic.AtomicBoolean(false);
        byte[] chunk = new byte[64];
        Thread writer = new Thread(() -> {
            while (!stop.get()) {
                try {
                    Files.write(busy, chunk, java.nio.file.StandardOpenOption.APPEND);
                    Thread.sleep(10L);
                } catch (Throwable ignored) {
                    return;
                }
            }
        }, "busy-writer");
        writer.setDaemon(true);
        long budget = SyncSession.settleBudgetMillis;
        long poll = SyncSession.settlePollMillis;
        SyncSession.settleBudgetMillis = 300L;
        SyncSession.settlePollMillis = 50L;
        writer.start();
        try {
            SyncSession session = new SyncSession(new AgentConfig(), log, null, instance, "Fgod");
            session.unionRules.add(rule("journeymap", "union"));

            assertTrue(SyncSession.collectSubmissions(session).isEmpty(),
                "还在写的文件本轮不该交上去");
        } finally {
            stop.set(true);
            writer.interrupt();
            writer.join(2_000L);
            SyncSession.settleBudgetMillis = budget;
            SyncSession.settlePollMillis = poll;
            log.close();
        }

        String text = new String(Files.readAllBytes(logDir.resolve("agent.log")), StandardCharsets.UTF_8);
        // 跳过必须点名：老实现只汇总成一行不点名的 DEBUG，出问题时根本查不出是哪几个文件。
        assertTrue(text.contains("WARN submit skipped (still being written): journeymap/busy.png"),
            "log should name the busy file, got:\n" + text);
    }

    private static Set<String> names(List<TarGzWriter.Entry> entries) {
        Set<String> out = new TreeSet<>();
        for (TarGzWriter.Entry entry : entries) {
            out.add(entry.name);
        }
        return out;
    }

    @Test
    @DisplayName("Every line-union file is submitted, not just options.txt")
    void submitsAllKeyRuleFiles(@TempDir Path instance) throws Exception {
        write(instance.resolve("options.txt"), "key_attack:key.mouse.left\n");
        write(instance.resolve("config/Waila.cfg"), "B:showOreDictTooltip=true\n");
        write(instance.resolve("config/NEI/client.cfg"), "inventory.hidden=false\n");

        SyncSession session = new SyncSession(new AgentConfig(), null, null, instance, "Fgod");
        session.keyRules.add(rule("options.txt", "line-union"));
        session.keyRules.add(rule("config/Waila.cfg", "line-union"));
        session.keyRules.add(rule("config/NEI/client.cfg", "line-union"));

        assertEquals(new TreeSet<>(Set.of("options.txt", "config/Waila.cfg", "config/NEI/client.cfg")),
            names(SyncSession.collectSubmissions(session)));
    }

    @Test
    @DisplayName("A single-file union rule (one config file set to per-player) is submitted too")
    void submitsSingleFileUnionRule(@TempDir Path instance) throws Exception {
        Path waila = write(instance.resolve("config/Waila.cfg"), "B:x=true\n");
        write(instance.resolve("config/other.cfg"), "keep-me-out\n");

        SyncSession session = new SyncSession(new AgentConfig(), null, null, instance, "Fgod");
        session.unionRules.add(rule("config/Waila.cfg", "union"));
        session.startedAtMillis = System.currentTimeMillis() - 60_000L;

        Set<String> names = names(SyncSession.collectSubmissions(session));
        // 服务端还没有这份（baseline 里没有），所以整份交上去
        assertEquals(new TreeSet<>(Set.of("config/Waila.cfg")), names);
        assertTrue(Files.isRegularFile(waila));
    }

    @Test
    @DisplayName("A single-file union rule that is unchanged and server-owned is not re-uploaded")
    void singleFileUnionRespectsBaseline(@TempDir Path instance) throws Exception {
        Path waila = write(instance.resolve("config/Waila.cfg"), "B:x=true\n");

        SyncSession session = new SyncSession(new AgentConfig(), null, null, instance, "Fgod");
        session.unionRules.add(rule("config/Waila.cfg", "union"));
        session.baseline.put("config/Waila.cfg", HashUtil.sha256Hex(waila));
        session.startedAtMillis = System.currentTimeMillis() - 60_000L;

        assertTrue(SyncSession.collectSubmissions(session).isEmpty());
    }

    private static DirRule rule(String path, String mode) {
        DirRule rule = new DirRule();
        rule.path = path;
        rule.localPath = path;
        rule.tier = "union";
        rule.mode = mode;
        return rule;
    }
}
