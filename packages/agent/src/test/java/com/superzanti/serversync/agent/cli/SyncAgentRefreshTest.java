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
import java.util.concurrent.atomic.AtomicLong;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * WO-15 验收：启动前上传会抬高服务端版本并改掉个人文件的 sha256，agent 必须在上传成功后
 * 重新拉一次清单再用新清单规划下载/合并，否则首跑必报 hash mismatch。
 *
 * <p>用真实的 {@link Main#execute} 跑，和启动器里的调用路径一致。</p>
 */
public class SyncAgentRefreshTest {

    private HttpServer server;
    private final AtomicInteger manifestRequests = new AtomicInteger();
    private final AtomicInteger submitRequests = new AtomicInteger();
    private final AtomicLong manifestVersion = new AtomicLong(10);
    /** 非 null 时，/submit 之后把版本设成这个值（用来模拟服务端回滚）。 */
    private volatile Long submitVersionOverride;
    private volatile boolean failSecondManifest;
    private final Map<String, byte[]> payloads = new ConcurrentHashMap<>();

    @AfterEach
    void stopServer() {
        if (server != null) {
            server.stop(0);
            server = null;
        }
        payloads.clear();
        submitVersionOverride = null;
        failSecondManifest = false;
        manifestVersion.set(10);
        manifestRequests.set(0);
        submitRequests.set(0);
    }

    private String start() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/manifest", (HttpExchange exchange) -> {
            int n = manifestRequests.incrementAndGet();
            if (failSecondManifest && n >= 2) {
                exchange.sendResponseHeaders(500, -1);
                exchange.close();
                return;
            }
            byte[] body = manifest(manifestVersion.get()).getBytes(StandardCharsets.UTF_8);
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
            // 模拟服务端：收到乙类文件后版本 +1，个人文件内容变成刚上传的那份。
            Long override = submitVersionOverride;
            if (override != null) {
                manifestVersion.set(override);
            } else {
                manifestVersion.incrementAndGet();
            }
            byte[] uploaded = payloads.get("__uploaded");
            if (uploaded != null && manifestVersion.get() > 10) {
                payloads.put("journeymap/waypoints/w.txt", uploaded);
            }
            byte[] body = "{\"version\":1,\"accepted\":[]}".getBytes(StandardCharsets.UTF_8);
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

    private static void writeState(Path instance, int version, long lastUploadedAt) throws IOException {
        String json = "{\"version\":" + version + ",\"alignedAt\":\"\",\"profile\":\"default\","
            + "\"downloaded\":0,\"deleted\":0,\"pendingDeletes\":[],\"pendingSubmits\":{},"
            + "\"lastUploadedAt\":" + lastUploadedAt + "}";
        Files.writeString(instance.resolve("state.json"), json, StandardCharsets.UTF_8);
    }

    private static Object[] sync(String... extra) {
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

    private void seedPayloads(byte[] mods, byte[] personalBefore, byte[] personalAfter) {
        payloads.put("mods/gtit.jar", mods);
        payloads.put("journeymap/waypoints/w.txt", personalBefore);
        payloads.put("__uploaded", personalAfter);
    }

    private static Path writePersonal(Path instance, byte[] content, long mtime) throws IOException {
        Path file = instance.resolve("journeymap/waypoints/w.txt");
        Files.createDirectories(file.getParent());
        Files.write(file, content);
        Files.setLastModifiedTime(file, FileTime.fromMillis(mtime));
        return file;
    }

    @Test
    @DisplayName("上传成功后刷新清单，用新版本的新 sha 继续，不再报 hash mismatch")
    void refreshAfterUploadUsesNewManifest(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        byte[] mods = "gtit-2.1.41".getBytes(StandardCharsets.UTF_8);
        byte[] oldPersonal = "old-personal".getBytes(StandardCharsets.UTF_8);
        byte[] newPersonal = "new-personal".getBytes(StandardCharsets.UTF_8);
        seedPayloads(mods, oldPersonal, newPersonal);
        String base = start();
        Path config = writeConfig(configDir, base);

        writePersonal(instance, newPersonal, System.currentTimeMillis() + 1000);

        Object[] run = sync("--config", config.toString(), "--instance", instance.toString(),
            "--upload-pending", "--no-gui");
        assertEquals(SyncResult.OK, codeOf(run), "stdout=" + run[1] + " stderr=" + run[2]);
        assertEquals(2, manifestRequests.get(), "上传成功后必须再拉一次清单");
        assertEquals(1, submitRequests.get());
        assertTrue(Files.isRegularFile(instance.resolve("mods/gtit.jar")));
        String summary = Files.readString(instance.resolve(".mcsync/last-sync.txt"), StandardCharsets.UTF_8);
        assertTrue(summary.contains("同步到版本 11"), summary);
    }

    @Test
    @DisplayName("没有待上传文件时不额外拉清单")
    void noPendingUploadRequestsManifestOnce(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        byte[] mods = "gtit-2.1.41".getBytes(StandardCharsets.UTF_8);
        byte[] personal = "same-personal".getBytes(StandardCharsets.UTF_8);
        seedPayloads(mods, personal, personal);
        String base = start();
        Path config = writeConfig(configDir, base);
        writeState(instance, 10, System.currentTimeMillis() + 100_000);
        writePersonal(instance, personal, System.currentTimeMillis() - 100_000);

        Object[] run = sync("--config", config.toString(), "--instance", instance.toString(),
            "--upload-pending", "--no-gui");
        assertEquals(SyncResult.OK, codeOf(run), "stdout=" + run[1] + " stderr=" + run[2]);
        assertEquals(1, manifestRequests.get(), "没有上传成功就不该刷新清单");
        assertEquals(0, submitRequests.get());
    }

    @Test
    @DisplayName("刷新清单失败只告警，不阻断、不新增失败类型")
    void refreshFailureDoesNotBlock(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        byte[] mods = "gtit-2.1.41".getBytes(StandardCharsets.UTF_8);
        byte[] personal = "new-personal".getBytes(StandardCharsets.UTF_8);
        seedPayloads(mods, personal, personal);
        failSecondManifest = true;
        String base = start();
        Path config = writeConfig(configDir, base);
        writePersonal(instance, personal, System.currentTimeMillis() + 1000);

        Object[] run = sync("--config", config.toString(), "--instance", instance.toString(),
            "--upload-pending", "--no-gui");
        assertEquals(SyncResult.OK, codeOf(run), "stdout=" + run[1] + " stderr=" + run[2]);
        assertEquals(2, manifestRequests.get());
        assertEquals(1, submitRequests.get());
        String summary = Files.readString(instance.resolve(".mcsync/last-sync.txt"), StandardCharsets.UTF_8);
        assertFalse(summary.contains("失败项"), summary);
        assertTrue(summary.contains("同步到版本 10"), summary);
    }

    @Test
    @DisplayName("上传后刷新的清单版本低于本机已同步版本，仍按回滚拦下（退出码 6）")
    void refreshStaleVersionStillRejected(@TempDir Path instance, @TempDir Path configDir) throws Exception {
        byte[] mods = "gtit-2.1.41".getBytes(StandardCharsets.UTF_8);
        byte[] oldPersonal = "old-personal".getBytes(StandardCharsets.UTF_8);
        byte[] newPersonal = "new-personal".getBytes(StandardCharsets.UTF_8);
        seedPayloads(mods, oldPersonal, newPersonal);
        submitVersionOverride = 8L;
        String base = start();
        Path config = writeConfig(configDir, base);
        writeState(instance, 10, 0L);
        writePersonal(instance, newPersonal, System.currentTimeMillis() + 1000);

        Object[] run = sync("--config", config.toString(), "--instance", instance.toString(),
            "--upload-pending", "--no-gui");
        assertEquals(SyncResult.EXIT_SERVER_STALE, codeOf(run),
            "stdout=" + run[1] + " stderr=" + run[2]);
        assertEquals(2, manifestRequests.get());
    }
}
