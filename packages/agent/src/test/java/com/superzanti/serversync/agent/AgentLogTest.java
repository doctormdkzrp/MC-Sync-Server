package com.superzanti.serversync.agent;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 日志轮转的测试。
 *
 * <p>不真的写 5 MB（那会让单测变慢），而是先把文件「撑」到阈值以上再写一行，
 * 验证的是轮转判定本身，而不是 I/O 吞吐。</p>
 */
public class AgentLogTest {

    @Test
    @DisplayName("An oversized log file is rotated to .1 and a fresh file is started")
    void rotatesOversizedFile(@TempDir Path dir) throws Exception {
        Path file = dir.resolve("agent.log");
        // 略超 5 MB 即可，不必正好等于。
        byte[] filler = new byte[(int) AgentLog.MAX_BYTES + 16];
        java.util.Arrays.fill(filler, (byte) 'x');
        Files.write(file, filler);

        AgentLog log = new AgentLog(file);
        try {
            log.info("after rotation");
        } finally {
            log.close();
        }

        Path backup = dir.resolve("agent.log.1");
        assertTrue(Files.isRegularFile(backup), "超限的日志要变成 .1");
        assertEquals(filler.length, Files.size(backup));
        assertTrue(Files.size(file) < AgentLog.MAX_BYTES, "新文件应该是空的或只有刚写的一行");
        assertTrue(Files.readString(file, StandardCharsets.UTF_8).contains("after rotation"));
    }

    @Test
    @DisplayName("Old backups shift upward and only MAX_BACKUPS of them are kept")
    void keepsBoundedNumberOfBackups(@TempDir Path dir) throws Exception {
        Path file = dir.resolve("agent.log");
        // 预置已有的 .1/.2/.3，内容各不相同，用来确认「后移」顺序。
        for (int i = 1; i <= AgentLog.MAX_BACKUPS; i++) {
            Files.write(dir.resolve("agent.log." + i), ("old-" + i).getBytes(StandardCharsets.UTF_8));
        }
        byte[] filler = new byte[(int) AgentLog.MAX_BYTES + 16];
        java.util.Arrays.fill(filler, (byte) 'x');
        Files.write(file, filler);

        AgentLog log = new AgentLog(file);
        try {
            log.info("trigger");
        } finally {
            log.close();
        }

        // 原来的 .1 应挪到 .2，.2→.3，.3 被顶掉。
        assertEquals("old-1", Files.readString(dir.resolve("agent.log.2"), StandardCharsets.UTF_8));
        assertEquals("old-2", Files.readString(dir.resolve("agent.log.3"), StandardCharsets.UTF_8));
        assertFalse(Files.exists(dir.resolve("agent.log.4")), "备份份数要有上限，不能无限增长");
    }

    @Test
    @DisplayName("A log below the limit is appended to, never rotated")
    void smallLogIsAppended(@TempDir Path dir) throws Exception {
        Path file = dir.resolve("agent.log");
        Files.write(file, "existing\n".getBytes(StandardCharsets.UTF_8));

        AgentLog log = new AgentLog(file);
        try {
            log.warn("second line");
        } finally {
            log.close();
        }

        String text = Files.readString(file, StandardCharsets.UTF_8);
        assertTrue(text.startsWith("existing"), "老内容要保留");
        assertTrue(text.contains("WARN second line"));
        assertFalse(Files.exists(dir.resolve("agent.log.1")));
    }

    @Test
    @DisplayName("A null or unwritable log path never throws")
    void loggingFailuresAreSwallowed(@TempDir Path dir) throws Exception {
        AgentLog noPath = new AgentLog(null);
        // 不给路径就等于不记日志，但调用方不该因此崩。
        noPath.info("ignored");
        noPath.warn("ignored");
        noPath.error("ignored");
        noPath.close();

        // 用一个「父级是文件」的路径让打开必然失败。
        Path blocker = dir.resolve("blocker");
        Files.write(blocker, new byte[0]);
        AgentLog broken = new AgentLog(blocker.resolve("agent.log"));
        broken.info("still fine");
        broken.close();
    }
}
