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
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.PrintStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * WO-16 验收：退出后只上传（{@code sync --upload-only}）。
 *
 * <p>只上传、不下载；摘要写 {@code last-upload.txt}，绝不覆盖 {@code last-sync.txt}，
 * 也不改 {@code state.version}。用真实的 {@link Main#execute} 跑。</p>
 */
public class SyncAgentUploadOnlyTest {

    private HttpServer server;
    private final AtomicInteger manifestRequests = new AtomicInteger();
    private final AtomicInteger submitRequests = new AtomicInteger();
    private volatile boolean failSubmit;
    private final Map<String, byte[]> payloads = new ConcurrentHashMap<>();

    @AfterEach
    void stopServer() {
        if (server != null) {
            server.stop(0);
            server = null;
        }
        payloads.clear();
        failSubmit = false;
        manifestRequests.set(0);
        submitRequests.set(0);
    }

    private String start() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/manifest", (HttpExchange exchange) -> {
            manifestRequests.incrementAndGet();
            byte[] body = manifest(10).getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        server.createContext("/submit", (HttpExchange exchange) -> {
            submitRequests.incrementAndGet();
            try (InputStream in = exchange.getRequestBody()) {
                while (in.read() != -1) {
                    // 丢弃 tar 内容，只数请求
                }
            }
            if (failSubmit) {
                exchange.sendResponseHeaders(500, -1);
                exchange.close();
                return;
            }
            byte[] body = "{\"version\":1,\"accepted\":[]}".getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        server.start();
        return "http://127.0.0.1:" + server.getAddress().getPort();
    }

    private String manifest(long version) {
        try {
            byte[] mods = payloads.getOrDefault("mods/gtit.jar", new byte[0]);
            byte[] personal = payloads.getOrDefault("journeymap/waypoints/w.txt", new byte[0]);
            String modEntry = entry("mods/gtit.jar", "mods", mods, "authoritative", "both");
            String personalEntry = entry("journeymap/waypoints/w.txt", "journeymap", personal, "union", "client");
            return "{\n"
                + "  \"protocol\": 2,\n"
                + "  \"version\": " + version + ",\n"
                + "  \"profile\": \"default\",\n"
                + "  \"dirs\": [\n"
                + "    {\"path\":\"mods\",\"tier\":\"authoritative\",\"owner\":\"both\",\"mode\":\"mirror\"},\n"
                + "    {\"path\":\"journeymap\",\"tier\":\"union\",\"owner\":\"client\",\"mode\":\"union\",\"perAccount\":true}\n"
                + "  ],\n"
                + "  \"files\": [\n    " + modEntry + ",\n    " + personalEntry + "\n  ]\n"
                + "}";
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private static String entry(String path, String dir, byte[] body, String tier, String owner) throws Exception {
        return "{\"path\":\"" + path + "\",\"dir\":\"" + dir + "\",\"size\":" + body.length
            + ",\"sha256\":\"" + HashUtil.sha256Hex(body) + "\",\"tier\":\"" + tier + "\",\"owner\":\"" + owner + "\"}";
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

    private static String readState(Path instance) throws IOException {
        return Files.readString(instance.resolve("state.json"), StandardCharsets.UTF_8);
    }

    private static Object[] run(String... extra) {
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
        return new Object[] {code, out.toString(StandardCharsets.UTF_8), err.toString(StandardCharsets.UTF_8)};
    }

    private static int codeOf(Object[] run) {
        return (Integer) run[0];
    }

    private static Path writePersonal(Path instance, byte[] content, long mtime) throws IOException {
        Path file = instance.resolve("journeymap/waypoints/w.txt");
        Files.createDirectories(file.getParent());
        Files.write(file, content);
        Files.setLastModifiedTime(file, FileTime.fromMillis(mtime));
        return file;
    }

    private static void writeOldSyncSummary(Path instance) throws IOException {
        Path file = instance.resolve(".mcsync/last-sync.txt");
        Files.createDirectories(file.getParent());
        Files.writeString(file, "old-sync-summary", StandardCharsets.UTF_8);
    }

    @Test
    @DisplayName("有新文件：上传一次、退出码 0、写 last-upload.txt、不碰 last-sync.txt 与 state.version")
    void uploadsOnly(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        payloads.put("mods/gtit.jar", "gtit-2.1.41".getBytes(StandardCharsets.UTF_8));
        payloads.put("journeymap/waypoints/w.txt", "old-personal".getBytes(StandardCharsets.UTF_8));
        writeOldSyncSummary(instance);
        String base = start();
        Path config = writeConfig(configDir, base);
        writePersonal(instance, "new-personal".getBytes(StandardCharsets.UTF_8),
            System.currentTimeMillis() + 1000);
        Files.writeString(instance.resolve("state.json"),
            "{\"version\":10,\"alignedAt\":\"\",\"profile\":\"default\",\"downloaded\":0,\"deleted\":0,"
                + "\"pendingDeletes\":[],\"pendingSubmits\":{},\"lastUploadedAt\":0}",
            StandardCharsets.UTF_8);

        Object[] result = run("--config", config.toString(), "--instance", instance.toString(),
            "--upload-only", "--no-gui", "--max-seconds", "120");
        assertEquals(SyncResult.OK, codeOf(result), "stdout=" + result[1] + " stderr=" + result[2]);
        assertEquals(1, submitRequests.get(), "应上传一次");
        assertEquals(1, manifestRequests.get(), "只上传不刷新清单");
        assertTrue(Files.isRegularFile(instance.resolve("journeymap/waypoints/w.txt")));
        assertFalse(Files.exists(instance.resolve("mods/gtit.jar")), "upload-only 不下载 mods");
        assertEquals("old-sync-summary",
            Files.readString(instance.resolve(".mcsync/last-sync.txt"), StandardCharsets.UTF_8),
            "last-sync.txt 不能被覆盖");
        String uploadSummary = Files.readString(instance.resolve(".mcsync/last-upload.txt"), StandardCharsets.UTF_8);
        assertTrue(uploadSummary.contains("上传 1 个"), uploadSummary);
        String state = readState(instance);
        assertTrue(state.contains("\"version\":10"), state);
        assertFalse(state.contains("\"lastUploadedAt\":0"), state);
    }

    @Test
    @DisplayName("无待上传：不提交、退出码 0、摘要写无待上传、不碰 last-sync.txt")
    void nothingToUpload(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        payloads.put("mods/gtit.jar", "gtit-2.1.41".getBytes(StandardCharsets.UTF_8));
        payloads.put("journeymap/waypoints/w.txt", "same-personal".getBytes(StandardCharsets.UTF_8));
        writeOldSyncSummary(instance);
        String base = start();
        Path config = writeConfig(configDir, base);
        long now = System.currentTimeMillis();
        Files.writeString(instance.resolve("state.json"),
            "{\"version\":10,\"alignedAt\":\"\",\"profile\":\"default\",\"downloaded\":0,\"deleted\":0,"
                + "\"pendingDeletes\":[],\"pendingSubmits\":{},\"lastUploadedAt\":" + (now + 100_000) + "}",
            StandardCharsets.UTF_8);
        writePersonal(instance, "same-personal".getBytes(StandardCharsets.UTF_8), now - 100_000);

        Object[] result = run("--config", config.toString(), "--instance", instance.toString(),
            "--upload-only", "--no-gui");
        assertEquals(SyncResult.OK, codeOf(result), "stdout=" + result[1] + " stderr=" + result[2]);
        assertEquals(0, submitRequests.get());
        String uploadSummary = Files.readString(instance.resolve(".mcsync/last-upload.txt"), StandardCharsets.UTF_8);
        assertTrue(uploadSummary.contains("无待上传"), uploadSummary);
        assertEquals("old-sync-summary",
            Files.readString(instance.resolve(".mcsync/last-sync.txt"), StandardCharsets.UTF_8));
    }

    @Test
    @DisplayName("连不上服务端：退出码 4，且不碰 last-sync.txt")
    void unreachableServerExits4(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        writeOldSyncSummary(instance);
        Path config = writeConfig(configDir, "http://127.0.0.1:1");
        writePersonal(instance, "new-personal".getBytes(StandardCharsets.UTF_8),
            System.currentTimeMillis() + 1000);

        Object[] result = run("--config", config.toString(), "--instance", instance.toString(),
            "--upload-only", "--no-gui");
        assertEquals(SyncResult.EXIT_CONNECT_FAILED, codeOf(result),
            "stdout=" + result[1] + " stderr=" + result[2]);
        assertEquals("old-sync-summary",
            Files.readString(instance.resolve(".mcsync/last-sync.txt"), StandardCharsets.UTF_8));
    }

    @Test
    @DisplayName("submit 失败：退出码 5")
    void submitFailureExits5(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        payloads.put("journeymap/waypoints/w.txt", "old-personal".getBytes(StandardCharsets.UTF_8));
        failSubmit = true;
        String base = start();
        Path config = writeConfig(configDir, base);
        writePersonal(instance, "new-personal".getBytes(StandardCharsets.UTF_8),
            System.currentTimeMillis() + 1000);

        Object[] result = run("--config", config.toString(), "--instance", instance.toString(),
            "--upload-only", "--no-gui");
        assertEquals(SyncResult.EXIT_TRANSFER_FAILED, codeOf(result),
            "stdout=" + result[1] + " stderr=" + result[2]);
        assertEquals(1, submitRequests.get());
    }
}
