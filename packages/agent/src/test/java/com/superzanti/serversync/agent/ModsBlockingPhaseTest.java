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
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * mods 阻塞阶段 + fail-closed 的回归测试（工单 WO-04 验收第 8、9 条）。
 *
 * <p>三条主线：</p>
 * <ol>
 *   <li><b>正常对齐</b>：先删后下，打一行 {@code mods sync (blocking) done}，放行。</li>
 *   <li><b>fail-closed 生效</b>：旧 jar 删不掉 → 决定退出码 3、error 日志带路径与
 *       {@code exiting with code 3}、中文提示，而且<b>新版没有被下载</b>。</li>
 *   <li><b>开关可回退</b>：{@code modsBlockingFailClosed=false} → 退出码 0、WARN、把路径排进
 *       {@code pendingDeletes} 等下次启动。</li>
 * </ol>
 *
 * <p>「决定是否 exit」与「真正 exit」是分开的：这里注入一个只记录退出码的
 * {@link ExitHandler}，测试进程不会被杀掉。</p>
 */
public class ModsBlockingPhaseTest {

    private HttpServer server;
    private final Map<String, AtomicInteger> hits = new ConcurrentHashMap<>();

    @AfterEach
    void cleanup() {
        ModsBlockingPhase.setRunnerFactory(null);
        if (server != null) {
            server.stop(0);
            server = null;
        }
    }

    private String start(String manifestJson, Map<String, List<byte[]>> files) throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/manifest", (HttpExchange exchange) -> {
            hits.computeIfAbsent("/manifest", key -> new AtomicInteger(0)).incrementAndGet();
            byte[] body = manifestJson.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        server.createContext("/f/", (HttpExchange exchange) -> {
            String path = exchange.getRequestURI().getPath().substring("/f/".length());
            List<byte[]> bodies = files.get(path);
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

    private static String manifest(String sha256, long size) {
        return manifestOf(fileEntry("mods/new.jar", sha256, size));
    }

    private static String fileEntry(String path, byte[] body) throws Exception {
        return fileEntry(path, HashUtil.sha256Hex(body), body.length);
    }

    private static String fileEntry(String path, String sha256, long size) {
        return "{\"path\":\"" + path + "\",\"dir\":\""
            + path.substring(0, path.lastIndexOf('/')) + "\",\"size\":" + size
            + ",\"sha256\":\"" + sha256 + "\",\"tier\":\"authoritative\",\"owner\":\"both\"}";
    }

    private static String manifestOf(String... fileEntries) {
        StringBuilder files = new StringBuilder();
        for (int i = 0; i < fileEntries.length; i++) {
            if (i > 0) {
                files.append(",\n");
            }
            files.append("    ").append(fileEntries[i]);
        }
        return "{\n"
            + "  \"protocol\": 2,\n"
            + "  \"version\": 12,\n"
            + "  \"profile\": \"default\",\n"
            + "  \"dirs\": [\n"
            + "    {\"path\":\"mods\",\"tier\":\"authoritative\",\"owner\":\"both\",\"mode\":\"mirror\"},\n"
            + "    {\"path\":\"config\",\"tier\":\"authoritative\",\"owner\":\"both\",\"mode\":\"mirror\"}\n"
            + "  ],\n"
            + "  \"files\": [\n"
            + files + "\n"
            + "  ]\n"
            + "}";
    }

    private static AgentConfig config(String serverUrl, Path instance) {
        AgentConfig config = new AgentConfig();
        config.serverUrl = serverUrl;
        config.instancePath = instance.toString();
        config.connectTimeoutSeconds = 2;
        config.readTimeoutSeconds = 5;
        config.downloadThreads = 2;
        config.usernameWaitSeconds = 0;
        // 阻塞阶段必须开着，否则整段逻辑压根不跑。
        config.modsBlocking = true;
        config.modsBlockingSeconds = 60;
        return config;
    }

    private static Path lockOldJar(Path instance) throws IOException {
        Path old = instance.resolve("mods/old.jar");
        Files.createDirectories(old.getParent());
        Files.write(old, "old".getBytes(StandardCharsets.UTF_8));
        return old;
    }

    /** 注入「删除必然失败」的 runner，模拟旧 jar 被游戏/启动器占用。 */
    private static void failAllDeletes() {
        ModsBlockingPhase.setRunnerFactory((config, log, http, instance, deadline) -> {
            SyncRunner runner = new SyncRunner(config, log, http, instance, deadline);
            runner.setFileDeleter(path -> {
                throw new IOException("locked by Minecraft");
            });
            runner.setDeleteRetrySleepMillis(0);
            return runner;
        });
    }

    @Test
    @DisplayName("A clean mods dir is aligned first (delete before download) and the launch proceeds")
    void alignsModsAndProceeds(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        byte[] fresh = "new-jar-content".getBytes(StandardCharsets.UTF_8);
        String base = start(manifest(HashUtil.sha256Hex(fresh), fresh.length),
            Map.of("mods/new.jar", List.of(fresh)));
        Path extra = lockOldJar(instance);
        Path logFile = logDir.resolve("agent.log");

        AgentLog log = new AgentLog(logFile);
        try {
            AgentConfig config = config(base, instance);
            AtomicReference<Integer> exitCode = new AtomicReference<>();
            ModsBlockingPhase.Result result = SyncAgent.runModsBlockingPhase(
                config, logDir, log, null, exitCode::set);

            assertTrue(result.executed, "准备成功就要真的跑阻塞阶段");
            assertTrue(result.blocked.isEmpty(), "没有占用就不该有 blocked");
            assertEquals(1, result.deleted, "旧的额外 jar 要删掉");
            assertEquals(1, result.downloaded, "缺的新版要下下来");
            assertTrue(result.completedRules.contains("mods"), "对齐完要标记规则已完成");
            assertFalse(Files.exists(extra), "旧 jar 应该已经删掉");
            assertTrue(Files.isRegularFile(instance.resolve("mods/new.jar")));
            assertEquals(null, exitCode.get(), "没有阻塞就不该调用 exit");

            String text = Files.readString(logFile);
            assertTrue(text.contains("mods sync (blocking) done"), "要按 §2.5 打汇总行：" + text);
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("Fail-closed: a locked mod jar stops the launch with exit code 3 and no new jar is downloaded")
    void failClosedBlocksLaunch(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        byte[] fresh = "brand-new-version".getBytes(StandardCharsets.UTF_8);
        // 复现 2026-11-25 事故的形状：服务端的新版叫 mods/new.jar，本地留着一个清单里没有的
        // mods/old.jar（同一个 modid 的旧文件名）→ 旧的要删、新的要下。
        String base = start(manifestOf(fileEntry("mods/new.jar", fresh)),
            Map.of("mods/new.jar", List.of(fresh)));
        Path old = lockOldJar(instance);
        Path logFile = logDir.resolve("agent.log");
        failAllDeletes();

        AgentLog log = new AgentLog(logFile);
        try {
            AgentConfig config = config(base, instance);
            assertTrue(config.modsBlockingFailClosed, "默认就是 fail-closed");
            AtomicReference<Integer> exitCode = new AtomicReference<>();
            ModsBlockingPhase.Result result = SyncAgent.runModsBlockingPhase(
                config, logDir, log, null, exitCode::set);

            assertFalse(result.blocked.isEmpty(), "删不掉要记进 blocked");
            assertEquals(SyncResult.MODS_BLOCKED, exitCode.get(), "默认开关下必须拦下启动，退出码 3");
            assertEquals(3, SyncResult.MODS_BLOCKED);
            assertEquals(0, result.downloaded, "被阻塞的规则不该再下任何东西");
            assertEquals(0, hits.getOrDefault("mods/new.jar", new AtomicInteger(0)).get(),
                "旧 jar 删不掉就别下新版——两份 jar 并存正是必崩的那个状态");
            assertEquals("old", Files.readString(old), "旧文件必须原样留着");

            String text = Files.readString(logFile);
            assertTrue(text.contains("skipping mods downloads: fail-closed will stop the launch"),
                "要有一行 WARN 说明整段下载被跳过：" + text);
            assertTrue(text.contains("mods sync blocked: mods/old.jar"), "要有一行 error 指明路径：" + text);
            assertTrue(text.contains("exiting with code 3"), "要说明按退出码 3 拦下：" + text);
            assertTrue(text.contains("正被其它进程占用，游戏无法安全启动"), "要有中文提示：" + text);
            assertTrue(text.contains("cannot delete mods/old.jar after 3 tries"),
                "删除失败要按次数写 error：" + text);
            assertTrue(text.contains("queued as pendingDelete"), "要说明已排队：" + text);

            // 就算这次拦下了，也得把路径留在 pendingDeletes 里，下次启动才有机会删掉。
            StateStore.State state = new StateStore(instance.resolve("state.json"), log).read();
            assertEquals(List.of("mods/old.jar"), state.pendingDeletes,
                "拦下启动时也要把待删路径落盘");
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("Switch off: the launch proceeds, logs a WARN and queues the path as pendingDelete")
    void failOpenWhenSwitchDisabled(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        byte[] fresh = "brand-new-version".getBytes(StandardCharsets.UTF_8);
        String base = start(manifestOf(fileEntry("mods/new.jar", fresh)),
            Map.of("mods/new.jar", List.of(fresh)));
        Path old = lockOldJar(instance);
        Path logFile = logDir.resolve("agent.log");
        failAllDeletes();

        AgentLog log = new AgentLog(logFile);
        try {
            AgentConfig config = config(base, instance);
            config.modsBlockingFailClosed = false;
            AtomicReference<Integer> exitCode = new AtomicReference<>();
            ModsBlockingPhase.Result result = SyncAgent.runModsBlockingPhase(
                config, logDir, log, null, exitCode::set);

            assertEquals(null, exitCode.get(), "开关关掉就不许拦启动");
            assertFalse(result.blocked.isEmpty(), "仍然要记下删不掉的文件");
            assertFalse(result.shouldFailClosed(config), "开关关掉后 shouldFailClosed 必须是 false");
            assertEquals("old", Files.readString(old), "文件仍然在");

            String text = Files.readString(logFile);
            assertTrue(text.contains("modsBlockingFailClosed=false"), "要打出走过的回退分支：" + text);
            assertTrue(text.contains("WARN"), "回退分支是 WARN 而不是 ERROR");
            assertFalse(text.contains("exiting with code 3"), "回退时不该出现拦下启动的日志：" + text);

            // 排队到下次启动：状态文件里必须能读到这个 rel path。
            StateStore.State state = new StateStore(instance.resolve("state.json"), log).read();
            assertEquals(List.of("mods/old.jar"), state.pendingDeletes);
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("pendingDeletes from the previous launch are retried first and cleared on success")
    void retriesPendingDeletesFirst(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        byte[] fresh = "new-jar-content".getBytes(StandardCharsets.UTF_8);
        String base = start(manifest(HashUtil.sha256Hex(fresh), fresh.length),
            Map.of("mods/new.jar", List.of(fresh)));
        Path stale = lockOldJar(instance);

        Path stateFile = instance.resolve("state.json");
        StateStore store = new StateStore(stateFile, new AgentLog(null));
        StateStore.State previous = new StateStore.State();
        previous.version = 11;
        previous.pendingDeletes = new java.util.ArrayList<>(List.of("mods/old.jar"));
        store.write(previous);

        Path logFile = logDir.resolve("agent.log");
        AgentLog log = new AgentLog(logFile);
        try {
            AgentConfig config = config(base, instance);
            AtomicReference<Integer> exitCode = new AtomicReference<>();
            ModsBlockingPhase.Result result = SyncAgent.runModsBlockingPhase(
                config, logDir, log, null, exitCode::set);

            assertTrue(result.blocked.isEmpty());
            assertEquals(null, exitCode.get());
            assertFalse(Files.exists(stale), "上次没删掉的文件这次启动要先删掉");

            StateStore.State after = new StateStore(stateFile, log).read();
            assertTrue(after.pendingDeletes.isEmpty(),
                "删成功后必须从 pendingDeletes 摘掉，否则每次启动都白试一遍：" + after.pendingDeletes);
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("Blocking phase stays off when the switch is disabled or the budget is zero")
    void blockingPhaseCanBeDisabled(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        String base = start(manifest("x", 1L), Map.of());
        AgentLog log = new AgentLog(logDir.resolve("agent.log"));
        try {
            AgentConfig off = config(base, instance);
            off.modsBlocking = false;
            AtomicReference<Integer> exitCode = new AtomicReference<>();
            ModsBlockingPhase.Result result = SyncAgent.runModsBlockingPhase(
                off, logDir, log, null, exitCode::set);
            assertFalse(result.executed, "modsBlocking=false 时不该跑阻塞阶段");
            assertEquals(0, hits.getOrDefault("/manifest", new AtomicInteger(0)).get(),
                "不跑阻塞阶段就不该去拉清单");

            AgentConfig zero = config(base, instance);
            zero.modsBlockingSeconds = 0;
            ModsBlockingPhase.Result zeroResult = SyncAgent.runModsBlockingPhase(
                zero, logDir, log, null, exitCode::set);
            assertFalse(zeroResult.executed, "modsBlockingSeconds=0 等于不阻塞");
        } finally {
            log.close();
        }
    }

    @Test
    @DisplayName("A server that cannot be reached only logs a warning and never blocks the launch")
    void unreachableServerNeverBlocks(@TempDir Path instance, @TempDir Path logDir) throws Exception {
        AgentLog log = new AgentLog(logDir.resolve("agent.log"));
        try {
            AgentConfig config = config("http://127.0.0.1:1", instance);
            config.connectTimeoutSeconds = 1;
            AtomicReference<Integer> exitCode = new AtomicReference<>();
            ModsBlockingPhase.Result result = SyncAgent.runModsBlockingPhase(
                config, logDir, log, null, exitCode::set);

            assertFalse(result.executed, "取不到清单就等于没跑");
            assertEquals(null, exitCode.get(), "服务端挂了绝不能拦启动");
            String text = Files.readString(logDir.resolve("agent.log"));
            assertTrue(text.contains("mods blocking phase skipped"), "只留一行 WARN 放行：" + text);
            assertNotNull(text);
        } finally {
            log.close();
        }
    }
}
