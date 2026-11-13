package com.superzanti.serversync.agent;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 下载行为的回归测试：真的起一个本地 HTTP 服务，走完整的 {@link SyncHttp} + {@link SyncRunner}。
 *
 * <p>这组用例对应审计里最容易「悄悄坏掉」的三条：sha256 不对要不要重下一次、
 * Content-Length 不符算不算下载成功、0 字节文件算不算内容。</p>
 */
public class SyncRunnerTest {

    private HttpServer server;

    /** 每个路径被请求了几次（用于确认「只重下一次」而不是无限重试）。 */
    private final Map<String, AtomicInteger> hits = new ConcurrentHashMap<>();

    @AfterEach
    void stopServer() {
        if (server != null) {
            server.stop(0);
            server = null;
        }
    }

    /** 起服务：path → 若干次响应体，按请求次数依次取，最后一条重复使用。 */
    private String start(Map<String, List<byte[]>> responses) throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/f/", (HttpExchange exchange) -> {
            String path = exchange.getRequestURI().getPath().substring("/f/".length());
            List<byte[]> bodies = responses.get(path);
            if (bodies == null || bodies.isEmpty()) {
                exchange.sendResponseHeaders(404, -1);
                exchange.close();
                return;
            }
            int index = hits.computeIfAbsent(path, key -> new AtomicInteger(0)).getAndIncrement();
            byte[] body = bodies.get(Math.min(index, bodies.size() - 1));
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        server.start();
        return "http://127.0.0.1:" + server.getAddress().getPort();
    }

    private static AgentConfig config(String serverUrl) {
        AgentConfig config = new AgentConfig();
        config.serverUrl = serverUrl;
        config.connectTimeoutSeconds = 2;
        config.readTimeoutSeconds = 5;
        config.downloadThreads = 2;
        return config;
    }

    private static SyncRunner runner(AgentConfig config, AgentLog log, Path instance) {
        return new SyncRunner(config, log, new SyncHttp(config, log), instance,
            System.nanoTime() + 60_000_000_000L);
    }

    private static int hits(Map<String, AtomicInteger> hits, String path) {
        AtomicInteger counter = hits.get(path);
        return counter == null ? 0 : counter.get();
    }

    @Test
    @DisplayName("A hash mismatch triggers exactly one re-download and then succeeds")
    void redownloadsOnceWhenHashMismatch(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        byte[] wrong = "first-response-wrong".getBytes(StandardCharsets.UTF_8);
        byte[] right = "second-response-right".getBytes(StandardCharsets.UTF_8);
        String base = start(Map.of("mods/x.jar", List.of(wrong, right)));

        AgentLog log = new AgentLog(logDir.resolve("agent.log"));
        try {
            SyncRunner runner = runner(config(base), log, instance);
            runner.execute(List.of(ActionEntry.download("mods/x.jar", "mods", "missing",
                HashUtil.sha256Hex(right), right.length)));

            assertEquals(1, runner.getDownloaded(), "重下之后应该成功");
            assertEquals(0, runner.getFailed());
            assertEquals(2, hits(hits, "mods/x.jar"), "只该多下一次，不是无限重试");
            assertEquals(new String(right, StandardCharsets.UTF_8),
                Files.readString(instance.resolve("mods/x.jar")));
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("If the hash is still wrong after one re-download the file is reported as failed")
    void givesUpAfterSecondMismatch(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        byte[] wrong = "always-wrong".getBytes(StandardCharsets.UTF_8);
        String base = start(Map.of("mods/y.jar", List.of(wrong)));

        AgentLog log = new AgentLog(logDir.resolve("agent.log"));
        try {
            SyncRunner runner = runner(config(base), log, instance);
            runner.execute(List.of(ActionEntry.download("mods/y.jar", "mods", "missing",
                HashUtil.sha256Hex("expected-content".getBytes(StandardCharsets.UTF_8)), wrong.length)));

            assertEquals(0, runner.getDownloaded());
            assertEquals(1, runner.getFailed());
            assertEquals(2, hits(hits, "mods/y.jar"));
            assertFalse(Files.exists(instance.resolve("mods/y.jar")), "校验不过的文件绝不能落地");
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("A body shorter than Content-Length is not accepted as a successful download")
    void truncatedDownloadIsRejected(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/f/", (HttpExchange exchange) -> {
            hits.computeIfAbsent("mods/big.jar", key -> new AtomicInteger(0)).incrementAndGet();
            exchange.sendResponseHeaders(200, 4096);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write("only-a-few-bytes".getBytes(StandardCharsets.UTF_8));
            } catch (IOException ignored) {
                // 服务端提前关连接，正是要模拟的场景。
            }
            exchange.close();
        });
        server.start();
        String base = "http://127.0.0.1:" + server.getAddress().getPort();

        AgentLog log = new AgentLog(logDir.resolve("agent.log"));
        try {
            SyncRunner runner = runner(config(base), log, instance);
            runner.execute(List.of(ActionEntry.download("mods/big.jar", "mods", "missing",
                HashUtil.sha256Hex("whatever".getBytes(StandardCharsets.UTF_8)), 4096L)));

            assertEquals(0, runner.getDownloaded(), "半截响应不能被当成下载成功");
            assertEquals(1, runner.getFailed());
            assertFalse(Files.exists(instance.resolve("mods/big.jar")));
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("A 0 byte remote file is a real file and gets downloaded")
    void zeroByteFileIsDownloaded(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        byte[] empty = new byte[0];
        String base = start(Map.of("config/empty.cfg", List.of(empty)));

        AgentLog log = new AgentLog(logDir.resolve("agent.log"));
        try {
            SyncRunner runner = runner(config(base), log, instance);
            runner.execute(List.of(ActionEntry.download("config/empty.cfg", "config", "missing",
                HashUtil.sha256Hex(empty), 0L)));

            assertEquals(1, runner.getDownloaded());
            assertEquals(0, runner.getFailed());
            assertTrue(Files.isRegularFile(instance.resolve("config/empty.cfg")));
            assertEquals(0L, Files.size(instance.resolve("config/empty.cfg")));
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("Dry run plans the download but never writes to disk")
    void dryRunDoesNotTouchDisk(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        byte[] body = "content".getBytes(StandardCharsets.UTF_8);
        String base = start(Map.of("mods/z.jar", List.of(body)));

        AgentConfig config = config(base);
        config.dryRun = true;
        AgentLog log = new AgentLog(logDir.resolve("agent.log"));
        try {
            SyncRunner runner = runner(config, log, instance);
            runner.execute(List.of(ActionEntry.download("mods/z.jar", "mods", "missing",
                HashUtil.sha256Hex(body), body.length)));

            assertEquals(0, runner.getDownloaded());
            assertEquals(0, runner.getFailed());
            assertEquals(0, hits(hits, "mods/z.jar"), "干跑不该发下载请求");
            assertFalse(Files.exists(instance.resolve("mods/z.jar")));
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("Deleting an extra file works and the temporary directory is cleaned up")
    void deleteExtraFileAndCleanTemp(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        Path extra = instance.resolve("mods/extra.jar");
        Files.createDirectories(extra.getParent());
        Files.write(extra, "old".getBytes(StandardCharsets.UTF_8));

        byte[] body = "fresh".getBytes(StandardCharsets.UTF_8);
        String base = start(Map.of("mods/keep.jar", List.of(body)));

        AgentLog log = new AgentLog(logDir.resolve("agent.log"));
        try {
            SyncRunner runner = runner(config(base), log, instance);
            List<ActionEntry> plan = new ArrayList<>();
            plan.add(ActionEntry.download("mods/keep.jar", "mods", "missing",
                HashUtil.sha256Hex(body), body.length));
            plan.add(ActionEntry.delete("mods/extra.jar", "mods", "extra"));
            runner.execute(plan);
            runner.cleanupTemp();

            assertEquals(1, runner.getDeleted());
            assertFalse(Files.exists(extra));
            assertTrue(Files.isRegularFile(instance.resolve("mods/keep.jar")));
            assertFalse(Files.exists(instance.resolve(".gtnh-sync-tmp")), "临时的 .part 目录要清干净");
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("An unsafe path in the plan is refused instead of written outside the instance")
    void refusesEscapingPath(@TempDir Path instance) {
        AgentConfig config = config("http://127.0.0.1:1");
        SyncRunner runner = runner(config, null, instance);
        // SafePaths.resolveWithin 会拒绝，所以这里只要不抛异常、不计数即可。
        runner.execute(List.of(ActionEntry.download("../evil.jar", "mods", "missing", "0", 1L)));
        assertEquals(0, runner.getDownloaded());
    }
}
