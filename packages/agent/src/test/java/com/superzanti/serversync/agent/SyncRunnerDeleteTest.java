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
 * 删除失败的回归测试：重试次数、blocked 记账、以及「删不掉就别再下新版」。
 *
 * <p>工单 WO-04 的三条硬要求在这里钉住：① 失败重试 3 次、间隔可调；② 三次都失败要写
 * error 日志（含完整路径与异常原文）并把路径记进 blocked/pendingDeletes；③ 同一个 rel path
 * 既然删不掉，就<b>不许</b>再下载新版覆盖它。</p>
 *
 * <p>「被占用」用可注入的 {@link SyncRunner.FileDeleter} 模拟而不是真的锁文件：Windows 上
 * 锁住文件确实会让 delete 抛异常，但 Linux 上删除仍会成功，用例就变成平台相关的了。</p>
 */
public class SyncRunnerDeleteTest {

    private HttpServer server;
    private final Map<String, AtomicInteger> hits = new ConcurrentHashMap<>();

    @AfterEach
    void stopServer() {
        if (server != null) {
            server.stop(0);
            server = null;
        }
    }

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

    private static Path lock(Path jar) throws IOException {
        Files.createDirectories(jar.getParent());
        Files.write(jar, "old".getBytes(StandardCharsets.UTF_8));
        return jar;
    }

    @Test
    @DisplayName("A file that never deletes is retried 3 times, logged at ERROR and recorded as blocked")
    void deleteRetriesThreeTimesThenBlocks(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        Path jar = lock(instance.resolve("mods/x.jar"));
        Path logFile = logDir.resolve("agent.log");

        AgentLog log = new AgentLog(logFile);
        try {
            SyncRunner runner = runner(config("http://127.0.0.1:1"), log, instance);
            AtomicInteger calls = new AtomicInteger(0);
            runner.setFileDeleter(path -> {
                calls.incrementAndGet();
                throw new IOException("locked by another process");
            });
            runner.setDeleteRetrySleepMillis(0);

            runner.execute(List.of(ActionEntry.delete("mods/x.jar", "mods", "extra")));

            assertEquals(SyncRunner.DEFAULT_DELETE_ATTEMPTS, calls.get(), "工单要求总共试 3 次");
            assertEquals(List.of("mods/x.jar"), runner.getBlocked());
            assertEquals(0, runner.getDeleted(), "删不掉不能记成已删除");
            assertTrue(Files.exists(jar), "文件确实还在");

            String text = Files.readString(logFile);
            assertTrue(text.contains("cannot delete mods/x.jar after 3 tries"), "error 日志要带路径与次数：" + text);
            assertTrue(text.contains("locked by another process"), "error 日志要带异常原文：" + text);
            assertTrue(text.contains("queued as pendingDelete"), "要说明已排队等下次启动：" + text);
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("A transient lock clears up and the second delete attempt succeeds")
    void deleteSucceedsOnRetry(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        Path jar = lock(instance.resolve("mods/y.jar"));
        AgentLog log = new AgentLog(logDir.resolve("agent.log"));
        try {
            SyncRunner runner = runner(config("http://127.0.0.1:1"), log, instance);
            AtomicInteger calls = new AtomicInteger(0);
            runner.setFileDeleter(path -> {
                if (calls.incrementAndGet() == 1) {
                    throw new IOException("transient lock");
                }
                return Files.deleteIfExists(path);
            });
            runner.setDeleteRetrySleepMillis(0);

            runner.execute(List.of(ActionEntry.delete("mods/y.jar", "mods", "extra")));

            assertEquals(2, calls.get(), "第二次就成功，不该再多试");
            assertEquals(1, runner.getDeleted());
            assertTrue(runner.getBlocked().isEmpty(), "救回来了就不该进 blocked");
            assertFalse(Files.exists(jar));
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("A path whose delete failed is never overwritten by a download of the new version")
    void blockedPathSkipsDownload(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        Path jar = lock(instance.resolve("mods/z.jar"));
        byte[] fresh = "brand-new-version".getBytes(StandardCharsets.UTF_8);
        String base = start(Map.of("mods/z.jar", List.of(fresh)));

        AgentLog log = new AgentLog(logDir.resolve("agent.log"));
        try {
            SyncRunner runner = runner(config(base), log, instance);
            runner.setFileDeleter(path -> {
                throw new IOException("locked by the game");
            });
            runner.setDeleteRetrySleepMillis(0);

            // 真实顺序：先删旧版，再下新版；两步针对同一个 rel path。
            List<ActionEntry> plan = new ArrayList<>();
            plan.add(ActionEntry.delete("mods/z.jar", "mods", "extra"));
            plan.add(ActionEntry.download("mods/z.jar", "mods", "size-mismatch",
                HashUtil.sha256Hex(fresh), fresh.length));
            runner.execute(plan);

            assertEquals(List.of("mods/z.jar"), runner.getBlocked());
            assertEquals(0, hits(hits, "mods/z.jar"), "删不掉的路径绝不能再去下新版");
            assertEquals(0, runner.getDownloaded());
            assertEquals("old", Files.readString(jar), "旧文件必须原样留着");
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("mergePending drops files that are gone and keeps the ones still locked")
    void mergePendingDropsDeletedKeepsBlocked(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        Path gone = lock(instance.resolve("mods/gone.jar"));
        Path locked = lock(instance.resolve("mods/locked.jar"));
        AgentLog log = new AgentLog(logDir.resolve("agent.log"));
        try {
            SyncRunner runner = runner(config("http://127.0.0.1:1"), log, instance);
            AtomicInteger calls = new AtomicInteger(0);
            runner.setFileDeleter(path -> {
                if (path.getFileName().toString().equals("locked.jar")) {
                    calls.incrementAndGet();
                    throw new IOException("still locked");
                }
                return Files.deleteIfExists(path);
            });
            runner.setDeleteRetrySleepMillis(0);

            runner.execute(List.of(
                ActionEntry.delete("mods/gone.jar", "mods", "extra"),
                ActionEntry.delete("mods/locked.jar", "mods", "extra")));

            assertFalse(Files.exists(gone));
            assertTrue(Files.exists(locked));
            assertEquals(3, calls.get());

            List<String> merged = runner.mergePending(List.of("mods/gone.jar"));
            assertEquals(List.of("mods/locked.jar"), merged,
                "删掉的要从 pendingDeletes 里摘掉，锁着的要留着等下次启动");
        } finally {
            log.close();
        }
    }
}
