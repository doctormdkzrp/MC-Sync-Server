package com.superzanti.serversync.agent.cli;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import com.superzanti.serversync.agent.HashUtil;
import com.superzanti.serversync.agent.SyncResult;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.PrintStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * {@code sync} 子命令的退出码与产物（WO-08 验收第 2、3、4、5、6 条）。
 *
 * <p>跑的是真 CLI（{@link Main#execute}）配一个本地假服务端，和在启动器里被调用的路径一致：
 * 退出码、{@code .mcsync/logs/sync-*.log}、{@code .mcsync/last-sync.txt} 都是真实落盘的。</p>
 */
public class CliSyncExitCodeTest {

    private HttpServer server;
    private final Map<String, byte[]> payloads = new ConcurrentHashMap<>();

    @AfterEach
    void stopServer() {
        if (server != null) {
            server.stop(0);
            server = null;
        }
        payloads.clear();
    }

    /** 起一个只会吐 manifest 和文件的服务端，返回 base url。 */
    private String start(String manifestJson, Map<String, byte[]> files) throws IOException {
        payloads.putAll(files);
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/manifest", (HttpExchange exchange) -> {
            byte[] body = manifestJson.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        server.createContext("/f/", (HttpExchange exchange) -> {
            String path = exchange.getRequestURI().getPath().substring("/f/".length());
            byte[] body = payloads.get(path);
            if (body == null) {
                exchange.sendResponseHeaders(404, -1);
                exchange.close();
                return;
            }
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        server.start();
        return "http://127.0.0.1:" + server.getAddress().getPort();
    }

    private static String manifest(long version, String... fileEntries) {        StringBuilder files = new StringBuilder();
        for (int i = 0; i < fileEntries.length; i++) {
            if (i > 0) {
                files.append(",\n");
            }
            files.append("    ").append(fileEntries[i]);
        }
        return "{\n"
            + "  \"protocol\": 2,\n"
            + "  \"version\": " + version + ",\n"
            + "  \"profile\": \"default\",\n"
            + "  \"dirs\": [\n"
            + "    {\"path\":\"mods\",\"tier\":\"authoritative\",\"owner\":\"both\",\"mode\":\"mirror\"}\n"
            + "  ],\n"
            + "  \"files\": [\n"
            + files + "\n"
            + "  ]\n"
            + "}";
    }

    private static String fileEntry(String path, byte[] body) throws Exception {
        return "{\"path\":\"" + path + "\",\"dir\":\"" + path.substring(0, path.lastIndexOf('/'))
            + "\",\"size\":" + body.length + ",\"sha256\":\"" + HashUtil.sha256Hex(body)
            + "\",\"tier\":\"authoritative\",\"owner\":\"both\"}";
    }

    private static Path writeConfig(Path dir, String serverUrl) throws IOException {
        Path config = dir.resolve("agent-config.json");
        String json = "{\n"
            + "  \"serverUrl\": \"" + serverUrl + "\",\n"
            + "  \"connectTimeoutSeconds\": 2,\n"
            + "  \"readTimeoutSeconds\": 5,\n"
            + "  \"downloadThreads\": 2,\n"
            + "  \"usernameWaitSeconds\": 0,\n"
            + "  \"modsBlocking\": false,\n"
            + "  \"modsBlockingSeconds\": 5\n"
            + "}";
        Files.writeString(config, json, StandardCharsets.UTF_8);
        return config;
    }

    /** 跑一次 sync，返回 {退出码, stdout, stderr}。 */
    private Object[] sync(String... extra) {
        PrintStream oldOut = System.out;
        PrintStream oldErr = System.err;
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ByteArrayOutputStream err = new ByteArrayOutputStream();
        int code;
        try {
            System.setOut(new PrintStream(out, true, StandardCharsets.UTF_8));
            System.setErr(new PrintStream(err, true, StandardCharsets.UTF_8));
            String[] argv = new String[extra.length + 1];
            argv[0] = "sync";
            System.arraycopy(extra, 0, argv, 1, extra.length);
            code = new Main().execute(argv);
        } finally {
            System.setOut(oldOut);
            System.setErr(oldErr);
        }
        return new Object[] {
            code, out.toString(StandardCharsets.UTF_8), err.toString(StandardCharsets.UTF_8)
        };
    }

    private static int codeOf(Object[] run) {
        return (Integer) run[0];
    }

    @Test
    @DisplayName("A clean instance syncs, exits 0 and writes the default log + summary")
    void successWritesDefaultArtifacts(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        byte[] jar = "gtit-2.1.41".getBytes(StandardCharsets.UTF_8);
        String base = start(manifest(141, fileEntry("mods/gtit.jar", jar)),
            Map.of("mods/gtit.jar", jar));
        Path config = writeConfig(configDir, base);

        Object[] run = sync("--config", config.toString(), "--instance", instance.toString(),
            "--no-gui");
        assertEquals(SyncResult.OK, codeOf(run), "stderr=" + run[2]);
        assertTrue(Files.isRegularFile(instance.resolve("mods/gtit.jar")), "文件要真下下来");

        Path logDir = instance.resolve(".mcsync/logs");
        assertTrue(Files.isDirectory(logDir), "默认日志目录 .mcsync/logs 要建出来");
        Path[] logs;
        try (var stream = Files.list(logDir)) {
            logs = stream.filter(path -> path.getFileName().toString().startsWith("sync-")).toArray(Path[]::new);
        }
        assertEquals(1, logs.length, "要写一份 sync-YYYYMMDD-HHmmss.log");
        assertTrue(logs[0].getFileName().toString().matches("sync-\\d{8}-\\d{6}\\.log"),
            "文件名带时间戳：" + logs[0]);
        String logText = Files.readString(logs[0], StandardCharsets.UTF_8);
        assertTrue(logText.contains("INFO  清单版本 141"), "日志要有版本行：" + logText);
        assertTrue(logText.contains("mods 新增 mods/gtit.jar"), "日志要列新增文件：" + logText);

        Path summary = instance.resolve(".mcsync/last-sync.txt");
        assertTrue(Files.isRegularFile(summary), "默认摘要要落盘");
        String summaryText = Files.readString(summary, StandardCharsets.UTF_8);
        assertTrue(summaryText.contains("同步到版本 141"), summaryText);
        assertTrue(summaryText.contains("mods      删除 0 个，新增 1 个"), summaryText);
        assertTrue(summaryText.contains("+ gtit.jar"), summaryText);
    }

    @Test
    @DisplayName("A second run with nothing changed is fast and the summary says 无变化")
    void secondRunReportsNoChange(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        byte[] jar = "stable".getBytes(StandardCharsets.UTF_8);
        String base = start(manifest(141, fileEntry("mods/gtit.jar", jar)),
            Map.of("mods/gtit.jar", jar));
        Path config = writeConfig(configDir, base);

        assertEquals(SyncResult.OK, codeOf(sync("--config", config.toString(),
            "--instance", instance.toString(), "--no-gui")));

        long started = System.nanoTime();
        Object[] second = sync("--config", config.toString(), "--instance", instance.toString(),
            "--no-gui");
        long elapsedMillis = (System.nanoTime() - started) / 1_000_000L;

        assertEquals(SyncResult.OK, codeOf(second), "stderr=" + second[2]);
        assertTrue(elapsedMillis < 5000, "第二轮不该重新下东西，实测 " + elapsedMillis + "ms");
        String summaryText = Files.readString(instance.resolve(".mcsync/last-sync.txt"),
            StandardCharsets.UTF_8);
        assertTrue(summaryText.contains("mods      无变化"), summaryText);
        assertTrue(summaryText.contains("config    无变化"), summaryText);
    }

    @Test
    @DisplayName("A vanished old jar is deleted and the summary lists its name, exit 0")
    void deleteIsReportedInSummary(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        byte[] jar = "new".getBytes(StandardCharsets.UTF_8);
        String base = start(manifest(142, fileEntry("mods/new.jar", jar)),
            Map.of("mods/new.jar", jar));
        Path config = writeConfig(configDir, base);
        Path old = instance.resolve("mods/gtit-old.jar");
        Files.createDirectories(old.getParent());
        Files.writeString(old, "old-version");

        Object[] run = sync("--config", config.toString(), "--instance", instance.toString(),
            "--no-gui");
        assertEquals(SyncResult.OK, codeOf(run), "stderr=" + run[2]);
        assertFalse(Files.exists(old), "旧 jar 要被删掉");
        String summaryText = Files.readString(instance.resolve(".mcsync/last-sync.txt"),
            StandardCharsets.UTF_8);
        assertTrue(summaryText.contains("mods      删除 1 个，新增 1 个"), summaryText);
        assertTrue(summaryText.contains("- gtit-old.jar"), summaryText);
        assertTrue(summaryText.contains("+ new.jar"), summaryText);
    }

    @Test
    @DisplayName("A locked old jar makes the launch fail with exit 3 and 无法删除 in the log")
    void lockedJarExitsWith3(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        byte[] jar = "new".getBytes(StandardCharsets.UTF_8);
        String base = start(manifest(143, fileEntry("mods/new.jar", jar)),
            Map.of("mods/new.jar", jar));
        Path config = writeConfig(configDir, base);
        Path locked = instance.resolve("mods/locked.jar");
        Files.createDirectories(locked.getParent());
        Files.writeString(locked, "in use by minecraft");

        // Windows 上只要还有打开的句柄，Files.delete 就会 AccessDenied —— 和游戏占用同名 jar 一样。
        try (FileInputStream handle = new FileInputStream(locked.toFile())) {
            assertNotNull(handle);
            Object[] run = sync("--config", config.toString(), "--instance", instance.toString(),
                "--no-gui");
            assertEquals(SyncResult.EXIT_MODS_DELETE_FAILED, codeOf(run),
                "删不掉要退出 3，stderr=" + run[2]);
            assertTrue(Files.exists(locked), "占着的文件当然还在");

            String logText = latestLogText(instance);
            assertTrue(logText.contains("无法删除") && logText.contains("mods/locked.jar"),
                "日志要有中文原因和文件名：" + logText);
            String summaryText = Files.readString(instance.resolve(".mcsync/last-sync.txt"),
                StandardCharsets.UTF_8);
            assertTrue(summaryText.contains("失败项"), summaryText);
            assertTrue(summaryText.contains("无法删除"), summaryText);
            assertTrue(summaryText.contains("mods      未完成（1 项失败）"),
                "有失败就不能写「无变化」：" + summaryText);
            assertTrue(summaryText.contains("退出码       3：mods 删除失败，游戏会因重复 mod 起不来"),
                summaryText);
            assertFalse(summaryText.contains("sync done"),
                "退出码描述不能是 CLI 的 message：" + summaryText);
        }
    }

    @Test
    @DisplayName("An unreachable server exits 4 and the log says 无法连接")
    void unreachableServerExitsWith4(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        // 端口 1 上不会有服务端；连接被拒比超时快，测试不用等。
        Path config = writeConfig(configDir, "http://127.0.0.1:1");

        Object[] run = sync("--config", config.toString(), "--instance", instance.toString(),
            "--no-gui");
        assertEquals(SyncResult.EXIT_CONNECT_FAILED, codeOf(run),
            "连不上要退出 4，stderr=" + run[2]);
        String logText = latestLogText(instance);
        assertTrue(logText.contains("无法连接"), "日志要有无法连接：" + logText);
        String summaryText = Files.readString(instance.resolve(".mcsync/last-sync.txt"),
            StandardCharsets.UTF_8);
        assertTrue(summaryText.contains("退出码       4"), summaryText);
    }

    @Test
    @DisplayName("A hash mismatch exits 5 and the summary shows the expected/actual prefix")
    void hashMismatchExitsWith5(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        byte[] promised = "server-content".getBytes(StandardCharsets.UTF_8);
        byte[] served = "corrupted-content".getBytes(StandardCharsets.UTF_8);
        // 清单按 promised 算 hash，服务端却给 served —— 模拟传输损坏/上传错了文件。
        String base = start(manifest(144, fileEntry("mods/bad.jar", promised)),
            Map.of("mods/bad.jar", served));
        Path config = writeConfig(configDir, base);

        Object[] run = sync("--config", config.toString(), "--instance", instance.toString(),
            "--no-gui");
        assertEquals(SyncResult.EXIT_TRANSFER_FAILED, codeOf(run),
            "校验不过要退出 5，stderr=" + run[2]);
        String summaryText = Files.readString(instance.resolve(".mcsync/last-sync.txt"),
            StandardCharsets.UTF_8);
        assertTrue(summaryText.contains("校验不符"), summaryText);
        assertTrue(summaryText.contains("退出码       5"), summaryText);
        assertFalse(Files.exists(instance.resolve("mods/bad.jar")),
            "hash 不对的临时文件不能被当成成品");
    }

    @Test
    @DisplayName("A server whose version went backwards exits 6 without touching files")
    void staleServerExitsWith6(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        byte[] jar = "x".getBytes(StandardCharsets.UTF_8);
        String base = start(manifest(139, fileEntry("mods/x.jar", jar)),
            Map.of("mods/x.jar", jar));
        Path config = writeConfig(configDir, base);
        // 本机上一轮已经同步到 141。
        Files.writeString(instance.resolve("state.json"),
            "{\"version\":141,\"profile\":\"default\"}", StandardCharsets.UTF_8);

        Object[] run = sync("--config", config.toString(), "--instance", instance.toString(),
            "--no-gui");
        assertEquals(SyncResult.EXIT_SERVER_STALE, codeOf(run),
            "服务端回滚要退出 6，stderr=" + run[2]);
        assertFalse(Files.exists(instance.resolve("mods/x.jar")), "版本落后时不该下载任何东西");
        String summaryText = Files.readString(instance.resolve(".mcsync/last-sync.txt"),
            StandardCharsets.UTF_8);
        assertTrue(summaryText.contains("退出码       6"), summaryText);
    }

    @Test
    @DisplayName("No instance path at all is a config error (exit 2), not a sync attempt")
    void missingInstanceExitsWith2(@TempDir Path configDir) throws Exception {
        Path config = writeConfig(configDir, "http://127.0.0.1:1");

        Object[] run = sync("--config", config.toString(), "--no-gui");
        assertEquals(SyncResult.CONFIG_ERROR, codeOf(run), "stderr=" + run[2]);
        assertTrue(((String) run[2]).contains("实例目录"), (String) run[2]);
    }

    @Test
    @DisplayName("--log-file / --summary-file override the defaults")
    void explicitArtifactPathsAreHonored(@TempDir Path instance, @TempDir Path configDir,
        @TempDir Path outDir) throws Exception {
        byte[] jar = "x".getBytes(StandardCharsets.UTF_8);
        String base = start(manifest(145, fileEntry("mods/x.jar", jar)),
            Map.of("mods/x.jar", jar));
        Path config = writeConfig(configDir, base);
        Path logFile = outDir.resolve("my-run.log");
        Path summaryFile = outDir.resolve("my-summary.txt");

        Object[] run = sync("--config", config.toString(), "--instance", instance.toString(),
            "--log-file", logFile.toString(), "--summary-file", summaryFile.toString());
        assertEquals(SyncResult.OK, codeOf(run), "stderr=" + run[2]);
        assertTrue(Files.isRegularFile(logFile), "显式日志路径要用");
        assertTrue(Files.isRegularFile(summaryFile), "显式摘要路径要用");
        assertFalse(Files.exists(instance.resolve(".mcsync/last-sync.txt")),
            "显式指定了就不再写默认位置");
    }

    private static String latestLogText(Path instance) throws IOException {
        Path dir = instance.resolve(".mcsync/logs");
        Path[] logs;
        try (var stream = Files.list(dir)) {
            logs = stream.filter(path -> path.getFileName().toString().startsWith("sync-"))
                .toArray(Path[]::new);
        }
        Map<String, Path> sorted = new LinkedHashMap<>();
        java.util.Arrays.sort(logs, java.util.Comparator.comparing(path -> path.getFileName().toString()));
        assertTrue(logs.length > 0, "至少要有一份日志");
        return Files.readString(logs[logs.length - 1], StandardCharsets.UTF_8);
    }
}
