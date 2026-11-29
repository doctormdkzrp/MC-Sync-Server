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
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 退出时上传失败的那批文件（{@code pendingSubmits}）必须在下次启动补传成功后被清掉，
 * 补传失败则原样保留 —— 否则要么每次启动都重传一遍，要么这批改动永远上不去。
 */
public class SubmitterTest {

    private HttpServer server;

    @AfterEach
    void stopServer() {
        if (server != null) {
            server.stop(0);
            server = null;
        }
    }

    /** 起一个假服务端：固定状态码，记下被 POST 了几次。 */
    private String start(int status, AtomicInteger posts) throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/submit", (HttpExchange exchange) -> {
            posts.incrementAndGet();
            byte[] body = "{\"version\":7,\"accepted\":[\"journeymap/a.png\"],\"keyLines\":0}"
                .getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(status, body.length);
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
        return config;
    }

    private static SyncSession session(AgentConfig config, Path instance, Path logFile) {
        AgentLog log = new AgentLog(logFile);
        return new SyncSession(config, log, new SyncHttp(config, log), instance, "Fgod");
    }

    private static Path write(Path file, String content) throws Exception {
        Files.createDirectories(file.getParent());
        return Files.write(file, content.getBytes(StandardCharsets.UTF_8));
    }

    @Test
    @DisplayName("A successful retry clears pendingSubmits from the state file")
    void successfulRetryClearsPending(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        AtomicInteger posts = new AtomicInteger();
        AgentConfig config = config(start(200, posts));

        Path map = write(instance.resolve("journeymap/day/0,0.png"), "newly-drawn-map");
        Path stateFile = instance.resolve("state.json");
        StateStore store = new StateStore(stateFile, new AgentLog(null));
        StateStore.State state = new StateStore.State();
        state.version = 7;
        state.pendingSubmits.put("journeymap/day/0,0.png", HashUtil.sha256Hex(map));
        store.write(state);

        // 从盘上重读一遍：模拟「下一次启动」的真实入口。
        StateStore.State reloaded = store.read();
        assertEquals(1, reloaded.pendingSubmits.size());

        SyncSession session = session(config, instance, logDir.resolve("agent.log"));
        try {
            Submitter.retryPending(session, reloaded, store, session.log);
        } finally {
            session.log.close();
        }

        assertEquals(1, posts.get(), "补传应该恰好 POST 一次");
        assertTrue(reloaded.pendingSubmits.isEmpty(), "补传成功后内存里要清空");
        assertTrue(store.read().pendingSubmits.isEmpty(), "补传成功后盘上也要清空");
        assertFalse(Files.exists(stateFile.resolveSibling("state.json.tmp")));
    }

    @Test
    @DisplayName("A failed retry keeps pendingSubmits so the next start tries again")
    void failedRetryKeepsPending(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        AtomicInteger posts = new AtomicInteger();
        AgentConfig config = config(start(500, posts));

        Path map = write(instance.resolve("journeymap/day/0,0.png"), "newly-drawn-map");
        Path stateFile = instance.resolve("state.json");
        StateStore store = new StateStore(stateFile, new AgentLog(null));
        StateStore.State state = new StateStore.State();
        state.pendingSubmits.put("journeymap/day/0,0.png", HashUtil.sha256Hex(map));
        store.write(state);

        StateStore.State reloaded = store.read();
        SyncSession session = session(config, instance, logDir.resolve("agent.log"));
        try {
            Submitter.retryPending(session, reloaded, store, session.log);
        } finally {
            session.log.close();
        }

        assertEquals(1, posts.get());
        assertEquals(1, reloaded.pendingSubmits.size(), "失败了不能丢，下次启动还得再试");
        assertEquals(1, store.read().pendingSubmits.size());
        // 补传失败只是警告，不能拦启动 —— 这里没有抛异常就说明没拦。
    }

    @Test
    @DisplayName("A pending entry whose local file changed is dropped as stale, not force-uploaded")
    void stalePendingIsDropped(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        AtomicInteger posts = new AtomicInteger();
        AgentConfig config = config(start(200, posts));

        Path map = write(instance.resolve("journeymap/day/0,0.png"), "content-after-the-failure");
        Path stateFile = instance.resolve("state.json");
        StateStore store = new StateStore(stateFile, new AgentLog(null));
        StateStore.State state = new StateStore.State();
        // 记的是失败那一刻的 hash，本地文件后来又变了：旧的这份已经过期。
        state.pendingSubmits.put("journeymap/day/0,0.png", "0000000000000000");
        store.write(state);

        StateStore.State reloaded = store.read();
        SyncSession session = session(config, instance, logDir.resolve("agent.log"));
        try {
            Submitter.retryPending(session, reloaded, store, session.log);
        } finally {
            session.log.close();
        }

        assertEquals(0, posts.get(), "过期内容不该硬塞上去");
        assertTrue(store.read().pendingSubmits.isEmpty(), "过期条目该清掉，交给本轮正常提交");
    }
}
