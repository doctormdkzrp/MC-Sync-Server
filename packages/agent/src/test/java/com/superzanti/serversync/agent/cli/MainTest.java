package com.superzanti.serversync.agent.cli;

import com.superzanti.serversync.agent.AgentConfig;
import com.superzanti.serversync.agent.AgentVersion;
import com.superzanti.serversync.agent.SyncResult;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 入口类 {@link Main#execute} 的行为测试（不调 System.exit，全部在进程内跑）。
 *
 * <p>只覆盖「不联网」的分支：version / help / init。sync 和 doctor 要看服务端和真实实例目录，
 * 由 {@code SyncRunnerTest} 与手工验证负责。</p>
 */
public class MainTest {

    /** 把 stdout/stderr 抓下来，同时保证测试后恢复，避免污染别的用例的输出。 */
    private String[] run(String... argv) {
        PrintStream oldOut = System.out;
        PrintStream oldErr = System.err;
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ByteArrayOutputStream err = new ByteArrayOutputStream();
        try {
            System.setOut(new PrintStream(out, true, StandardCharsets.UTF_8));
            System.setErr(new PrintStream(err, true, StandardCharsets.UTF_8));
            new Main().execute(argv);
        } finally {
            System.setOut(oldOut);
            System.setErr(oldErr);
        }
        return new String[] {
            out.toString(StandardCharsets.UTF_8), err.toString(StandardCharsets.UTF_8)
        };
    }

    private int code(String... argv) {
        PrintStream oldOut = System.out;
        PrintStream oldErr = System.err;
        try {
            System.setOut(new PrintStream(new ByteArrayOutputStream(), true, StandardCharsets.UTF_8));
            System.setErr(new PrintStream(new ByteArrayOutputStream(), true, StandardCharsets.UTF_8));
            return new Main().execute(argv);
        } finally {
            System.setOut(oldOut);
            System.setErr(oldErr);
        }
    }

    @Test
    @DisplayName("version prints the agent version and exits 0")
    void versionCommand() {
        String[] streams = run("version");
        assertEquals(AgentVersion.VERSION, streams[0].trim());
        assertEquals(SyncResult.OK, code("version"));
    }

    @Test
    @DisplayName("version --json prints a parseable one line object")
    void versionJson() {
        String[] streams = run("version", "--json");
        String text = streams[0].trim();
        assertTrue(text.startsWith("{") && text.endsWith("}"));
        assertTrue(text.contains("\"version\""));
        assertTrue(text.contains(AgentVersion.VERSION));
    }

    @Test
    @DisplayName("No arguments prints usage and exits 0")
    void noArgumentsPrintsUsage() {
        String[] streams = run();
        assertTrue(streams[0].contains("sync"), "用法里要列出 sync");
        assertTrue(streams[0].contains("doctor"), "用法里要列出 doctor");
        assertTrue(streams[0].contains("init"), "用法里要列出 init");
        assertEquals(SyncResult.OK, code());
    }

    @Test
    @DisplayName("An unknown option is a config error and prints to stderr")
    void unknownOptionIsConfigError() {
        String[] streams = run("sync", "--nope");
        assertTrue(streams[1].contains("未知选项"), "错误要写 stderr：" + streams[1]);
        assertEquals(SyncResult.CONFIG_ERROR, code("sync", "--nope"));
    }

    @Test
    @DisplayName("help clears earlier parse errors instead of failing")
    void helpWins() {
        assertEquals(SyncResult.OK, code("sync", "--nope", "--help"));
    }

    @Test
    @DisplayName("init writes a config that AgentConfig can read back")
    void initWritesReadableConfig(@TempDir Path dir) {
        Path config = dir.resolve("agent-config.json");
        String[] streams = run("init",
            "--server-url", "http://127.0.0.1:38080",
            "--instance", "D:\\instances\\GTNH",
            "--token", "tok123",
            "--config", config.toString());

        assertEquals("", streams[1], "不该有错误输出：" + streams[1]);
        assertTrue(Files.isRegularFile(config), "配置文件要真的落盘");

        AgentConfig loaded = AgentConfig.load(config);
        assertNotNull(loaded);
        assertEquals("http://127.0.0.1:38080", loaded.serverUrl);
        assertEquals("D:\\instances\\GTNH", loaded.instancePath);
        assertEquals("tok123", loaded.submitToken);
        assertEquals("state.json", loaded.stateFile);
        assertEquals("GTNH", loaded.packName);
        assertTrue(loaded.ignoreGlobs.stream().anyMatch(glob -> glob.equals("**/*.tmp")),
            "§4.2 的忽略清单要齐");
    }

    @Test
    @DisplayName("init refuses to overwrite an existing config unless --force is given")
    void initRespectsExistingFile(@TempDir Path dir) throws Exception {
        Path config = dir.resolve("agent-config.json");
        Files.write(config, "{\"serverUrl\":\"http://keep\"}".getBytes(StandardCharsets.UTF_8));

        String[] first = run("init", "--server-url", "http://new", "--instance", dir.toString(),
            "--config", config.toString());
        assertTrue(first[1].contains("已存在"), "要提示未覆盖：" + first[1]);
        assertTrue(Files.readString(config, StandardCharsets.UTF_8).contains("keep"),
            "玩家手改过的内容不能被默默覆盖");
        assertEquals(SyncResult.CONFIG_ERROR, code("init", "--server-url", "http://new",
            "--instance", dir.toString(), "--config", config.toString()));

        int forced = code("init", "--server-url", "http://new", "--instance", dir.toString(),
            "--config", config.toString(), "--force");
        assertEquals(SyncResult.OK, forced);
        assertTrue(Files.readString(config, StandardCharsets.UTF_8).contains("http://new"));
    }

    @Test
    @DisplayName("init without server url or instance is a config error")
    void initRequiresArguments(@TempDir Path dir) {
        String[] noUrl = run("init", "--instance", dir.toString(),
            "--config", dir.resolve("a.json").toString());
        assertTrue(noUrl[1].contains("--server-url"), noUrl[1]);
        assertEquals(SyncResult.CONFIG_ERROR, code("init", "--instance", dir.toString(),
            "--config", dir.resolve("a.json").toString()));

        String[] noInstance = run("init", "--server-url", "http://x",
            "--config", dir.resolve("b.json").toString());
        assertTrue(noInstance[1].contains("--instance"), noInstance[1]);
        assertEquals(SyncResult.CONFIG_ERROR, code("init", "--server-url", "http://x",
            "--config", dir.resolve("b.json").toString()));
    }

    @Test
    @DisplayName("sync with a missing config file is a config error, not a crash")
    void syncWithoutConfig(@TempDir Path dir) {
        Path missing = dir.resolve("nope.json");
        String[] streams = run("sync", "--config", missing.toString());
        assertTrue(streams[1].contains("配置无法读取"), streams[1]);
        assertEquals(SyncResult.CONFIG_ERROR, code("sync", "--config", missing.toString()));
        assertFalse(Files.exists(missing), "sync 不该顺手创建配置文件");
    }
}
