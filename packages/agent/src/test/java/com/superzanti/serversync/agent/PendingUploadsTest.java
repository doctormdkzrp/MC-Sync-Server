package com.superzanti.serversync.agent;

import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 启动前上传个人数据（WO-10）：筛选口径、成功记账、失败不改退出码。
 *
 * <p>「乙类」按清单规则算：union 目录（journeymap）与 line-union 单文件（options.txt）。
 * 判定只看 mtime 与 {@code lastUploadedAt} 的关系。</p>
 */
public class PendingUploadsTest {

    private HttpServer server;
    private final AtomicInteger submitCalls = new AtomicInteger();

    @AfterEach
    void tearDown() {
        if (server != null) {
            server.stop(0);
            server = null;
        }
        submitCalls.set(0);
    }

    private static AgentLog silentLog() {
        return new AgentLog(null);
    }

    private static DirRule unionRule(String path) {
        DirRule rule = new DirRule();
        rule.path = path;
        rule.tier = "union";
        rule.owner = "client";
        rule.mode = "union";
        rule.perAccount = true;
        return rule;
    }

    private static DirRule keyRule(String path) {
        DirRule rule = new DirRule();
        rule.path = path;
        rule.tier = "authoritative";
        rule.owner = "client";
        rule.mode = "line-union";
        rule.perAccount = true;
        rule.linePrefix = "key.options";
        return rule;
    }

    /** 造实例目录：journeymap 两个文件 + options.txt + 一个不该被传的 mods 文件。 */
    private static void writeFixture(Path instance) throws Exception {
        Files.createDirectories(instance.resolve("journeymap/waypoints"));
        Files.write(instance.resolve("journeymap/waypoints/a.txt"), "a".getBytes(StandardCharsets.UTF_8));
        Files.write(instance.resolve("journeymap/waypoints/b.txt"), "b".getBytes(StandardCharsets.UTF_8));
        Files.write(instance.resolve("options.txt"), "key.options:fov:0.5\n".getBytes(StandardCharsets.UTF_8));
        Files.createDirectories(instance.resolve("mods"));
        Files.write(instance.resolve("mods/mod.jar"), "jar".getBytes(StandardCharsets.UTF_8));
    }

    private static SyncSession session(Path instance, SyncHttp http) {
        AgentConfig config = new AgentConfig();
        config.serverUrl = "http://127.0.0.1:1";
        config.uploadPending = true;
        SyncSession session = new SyncSession(config, silentLog(), http, instance, "default");
        session.unionRules.add(unionRule("journeymap"));
        session.keyRules.add(keyRule("options.txt"));
        return session;
    }

    /** 起一个只认 /submit 的假服务端。 */
    private String startServer(int status) throws Exception {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/submit", exchange -> {
            submitCalls.incrementAndGet();
            byte[] body = "{\"version\":1,\"accepted\":[]}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(status, body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        server.start();
        return "http://127.0.0.1:" + server.getAddress().getPort();
    }

    @Test
    @DisplayName("候选只认乙类规则：union 目录 + line-union 单文件，mods 不参与")
    void candidatesOnlyFromPersonalRules(@TempDir Path tmp) throws Exception {
        Path instance = tmp.resolve("inst");
        writeFixture(instance);

        Map<String, Path> candidates = PendingUploads.collectCandidates(session(instance, null), 0L, silentLog());

        assertEquals(3, candidates.size(), "应只有乙类的 3 个文件: " + candidates.keySet());
        assertTrue(candidates.containsKey("journeymap/waypoints/a.txt"));
        assertTrue(candidates.containsKey("journeymap/waypoints/b.txt"));
        assertTrue(candidates.containsKey("options.txt"));
        assertFalse(candidates.containsKey("mods/mod.jar"), "mods 不是乙类，不该被传");
    }

    @Test
    @DisplayName("cutoff 之后没改过的文件不上传")
    void olderThanCutoffIsSkipped(@TempDir Path tmp) throws Exception {
        Path instance = tmp.resolve("inst");
        writeFixture(instance);
        long now = System.currentTimeMillis();
        Map<String, Path> candidates =
            PendingUploads.collectCandidates(session(instance, null), now + 60_000L, silentLog());
        assertTrue(candidates.isEmpty(), "mtime 都早于 cutoff，一个都不该传: " + candidates.keySet());
    }

    @Test
    @DisplayName("lastUploadedAt=0 时全传，并写回新的时间戳")
    void firstRunUploadsEverythingAndStamps(@TempDir Path tmp) throws Exception {
        Path instance = tmp.resolve("inst");
        writeFixture(instance);
        Path stateFile = tmp.resolve("state.json");
        StateStore store = new StateStore(stateFile, silentLog());
        StateStore.State state = new StateStore.State();
        store.write(state);

        SyncHttp http = new SyncHttp(configFor(startServer(200)), silentLog());
        PendingUploads.Result result = PendingUploads.run(session(instance, http), store, state, silentLog());

        assertTrue(result.executed);
        assertEquals(3, result.uploaded);
        assertEquals(0, result.failed);
        assertEquals(1, submitCalls.get(), "应当只打一次 POST /submit");
        assertTrue(result.lastUploadedAt > 0L);
        // state.json 里也要落下来
        StateStore.State reread = store.read();
        assertEquals(result.lastUploadedAt, reread.lastUploadedAt);
    }

    @Test
    @DisplayName("不动文件再跑：上传 0 个")
    void secondRunUploadsNothing(@TempDir Path tmp) throws Exception {
        Path instance = tmp.resolve("inst");
        writeFixture(instance);
        Path stateFile = tmp.resolve("state.json");
        StateStore store = new StateStore(stateFile, silentLog());
        StateStore.State state = new StateStore.State();
        store.write(state);

        SyncHttp http = new SyncHttp(configFor(startServer(200)), silentLog());
        PendingUploads.run(session(instance, http), store, state, silentLog());
        int callsAfterFirst = submitCalls.get();

        PendingUploads.Result second = PendingUploads.run(session(instance, http), store, state, silentLog());
        assertEquals(0, second.uploaded);
        assertEquals(0, second.failed);
        assertEquals(callsAfterFirst, submitCalls.get(), "没有待传文件时不该发请求");
    }

    @Test
    @DisplayName("只改一个文件：只传那一个")
    void onlyTouchedFileIsUploaded(@TempDir Path tmp) throws Exception {
        Path instance = tmp.resolve("inst");
        writeFixture(instance);
        Path stateFile = tmp.resolve("state.json");
        StateStore store = new StateStore(stateFile, silentLog());
        StateStore.State state = new StateStore.State();
        store.write(state);

        SyncHttp http = new SyncHttp(configFor(startServer(200)), silentLog());
        PendingUploads.run(session(instance, http), store, state, silentLog());

        // 把 options.txt 改成「刚写过」
        Path options = instance.resolve("options.txt");
        Files.write(options, "key.options:fov:1.0\n".getBytes(StandardCharsets.UTF_8));
        Files.setLastModifiedTime(options, FileTime.fromMillis(System.currentTimeMillis()));

        PendingUploads.Result second = PendingUploads.run(session(instance, http), store, state, silentLog());
        assertEquals(1, second.uploaded);
    }

    @Test
    @DisplayName("服务端 5xx：WARN 且不更新时间戳、不改退出码")
    void serverErrorKeepsStamp(@TempDir Path tmp) throws Exception {
        Path instance = tmp.resolve("inst");
        writeFixture(instance);
        Path stateFile = tmp.resolve("state.json");
        StateStore store = new StateStore(stateFile, silentLog());
        StateStore.State state = new StateStore.State();
        store.write(state);

        SyncHttp http = new SyncHttp(configFor(startServer(500)), silentLog());
        PendingUploads.Result result = PendingUploads.run(session(instance, http), store, state, silentLog());

        assertEquals(0, result.uploaded);
        assertEquals(3, result.failed);
        assertEquals(0L, result.lastUploadedAt, "传失败就不能记账，否则这几份永远传不上去");
        assertEquals(0L, store.read().lastUploadedAt);
    }

    @Test
    @DisplayName("dryRun 不跑上传、不发请求")
    void dryRunDoesNothing(@TempDir Path tmp) throws Exception {
        Path instance = tmp.resolve("inst");
        writeFixture(instance);
        Path stateFile = tmp.resolve("state.json");
        StateStore store = new StateStore(stateFile, silentLog());
        StateStore.State state = new StateStore.State();

        SyncSession session = session(instance, new SyncHttp(configFor(startServer(200)), silentLog()));
        session.config.dryRun = true;
        PendingUploads.Result result = PendingUploads.run(session, store, state, silentLog());

        assertFalse(result.executed);
        assertEquals(0, result.uploaded);
        assertEquals(0, submitCalls.get());
    }

    private static AgentConfig configFor(String serverUrl) {
        AgentConfig config = new AgentConfig();
        config.serverUrl = serverUrl;
        config.connectTimeoutSeconds = 2;
        config.readTimeoutSeconds = 5;
        config.uploadPending = true;
        return config;
    }

    @Test
    @DisplayName("union 单文件规则（根就是文件）也能被扫到")
    void singleFileUnionRule(@TempDir Path tmp) throws Exception {
        Path instance = tmp.resolve("inst");
        Files.createDirectories(instance.resolve("config"));
        Files.write(instance.resolve("config/x.cfg"), "k=v\n".getBytes(StandardCharsets.UTF_8));

        SyncSession session = session(instance, null);
        session.unionRules.clear();
        session.unionRules.add(unionRule("config/x.cfg"));

        List<Path> found = new java.util.ArrayList<>(
            PendingUploads.collectCandidates(session, 0L, silentLog()).values());
        assertEquals(1, found.size());
        assertNotNull(found.get(0));
        assertEquals("x.cfg", found.get(0).getFileName().toString());
    }
}
