package com.superzanti.serversync.agent;

import com.eclipsesource.json.Json;
import com.eclipsesource.json.JsonValue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Exit-time uploader. Builds a gzip tar of the options file plus locally
 * changed union files, POSTs it to /submit, and never retries or blocks the
 * JVM shutdown path on failure.
 *
 * <p>上传失败（断网、超时、服务端 5xx）不丢：待传清单落到 state 文件的
 * {@code pendingSubmits}，下一次启动的阻塞阶段最先补传。</p>
 */
public final class Submitter {
    private Submitter() {
    }

    public static void run(SyncSession session, AgentLog log) {
        try {
            if (session == null) {
                return;
            }
            if (session.config != null && session.config.dryRun) {
                info(log, "[dryRun] would submit local changes, skipped");
                return;
            }

            // 本轮新写的 + 上一轮没送出去的（内容没被改过的才算数）。
            Map<String, TarGzWriter.Entry> merged = new LinkedHashMap<>();
            for (TarGzWriter.Entry entry : SyncSession.collectSubmissions(session)) {
                merged.put(entry.name, entry);
            }
            StateStore stateStore = stateStore(session);
            StateStore.State state = stateStore == null ? null : stateStore.read();
            int pendingCount = state == null || state.pendingSubmits == null ? 0 : state.pendingSubmits.size();
            if (pendingCount > 0) {
                for (TarGzWriter.Entry entry : collectPending(session, state.pendingSubmits, log)) {
                    merged.putIfAbsent(entry.name, entry);
                }
            }
            if (merged.isEmpty()) {
                info(log, "nothing to submit");
                return;
            }

            int shipped = submitEntries(session, new ArrayList<>(merged.values()), log);
            if (state == null) {
                return;
            }
            if (shipped >= 0) {
                // 传成功（含上一轮补传进来的）：清掉，别让它们一直挂着。
                if (pendingCount > 0) {
                    state.pendingSubmits.clear();
                    stateStore.write(state);
                }
            } else {
                // 失败：记下来，下次启动补传。内容 hash 一起存，恢复时才能判是否已被改过。
                for (TarGzWriter.Entry entry : merged.values()) {
                    state.pendingSubmits.put(entry.name, HashUtil.sha256Hex(entry.data));
                }
                stateStore.write(state);
                warn(log, "submit pending kept for next start: " + state.pendingSubmits.size() + " entr(ies)");
            }
        } catch (Throwable t) {
            warn(log, "submit failed: " + t);
        }
    }

    /**
     * 启动时补传上一轮没送出去的 union 文件。
     *
     * <p>和 {@code pendingDeletes} 同一优先级：玩家还没进游戏，先把上次欠的账还了。
     * 失败只 WARN 并保留在 {@code pendingSubmits} 里下次再试，<b>不拦启动</b>。</p>
     */
    static void retryPending(SyncSession session, StateStore.State state, StateStore stateStore, AgentLog log) {
        if (session == null || state == null || state.pendingSubmits == null || state.pendingSubmits.isEmpty()) {
            return;
        }
        if (session.config != null && session.config.dryRun) {
            return;
        }
        int count = state.pendingSubmits.size();
        List<TarGzWriter.Entry> entries = collectPending(session, state.pendingSubmits, log);
        if (entries.isEmpty()) {
            // 内容都变了 / 文件没了：过期，清掉，交给本轮正常提交流程。
            state.pendingSubmits.clear();
            if (stateStore != null) {
                stateStore.write(state);
            }
            info(log, "pending submits dropped (stale): " + count + " entr(ies)");
            return;
        }
        info(log, "retrying pending submits from last run: " + entries.size() + " entr(ies)");
        int shipped = submitEntries(session, entries, log);
        if (shipped >= 0) {
            state.pendingSubmits.clear();
            if (stateStore != null) {
                stateStore.write(state);
            }
        } else {
            warn(log, "pending submits kept for next start: " + entries.size() + " entr(ies)");
        }
    }

    /**
     * 把上一轮没送出去、且内容没被改过的文件读回来。
     *
     * <p>内容变了说明这份 pending 已经过期：不硬塞旧内容，交给本轮正常提交逻辑。</p>
     */
    static List<TarGzWriter.Entry> collectPending(SyncSession session, Map<String, String> pending, AgentLog log) {
        List<TarGzWriter.Entry> out = new ArrayList<>();
        if (pending == null || pending.isEmpty()) {
            return out;
        }
        for (Map.Entry<String, String> item : pending.entrySet()) {
            String rel = item.getKey();
            String hash = item.getValue();
            try {
                Path local = SyncSession.resolveLocal(session.instance, rel);
                if (local == null || !Files.isRegularFile(local)) {
                    continue;
                }
                if (hash != null && !hash.isEmpty() && !hash.equalsIgnoreCase(HashUtil.sha256Hex(local))) {
                    continue;
                }
                out.add(new TarGzWriter.Entry(rel, Files.readAllBytes(local)));
            } catch (Throwable t) {
                warn(log, "pending submit candidate failed: " + rel + ": " + t);
            }
        }
        return out;
    }

    /**
     * 打 tar 并 POST 上去。
     *
     * @return 实际上传的条目数；失败返回 -1
     */
    static int submitEntries(SyncSession session, List<TarGzWriter.Entry> entries, AgentLog log) {
        Path temp = null;
        try {
            temp = SyncAgent.agentJarDir().resolve("gtnh-sync-submit-" + currentPid() + ".tar.gz");
            List<String> skipped = new ArrayList<>();
            TarGzWriter.writeSkipping(temp, entries, skipped);
            if (!skipped.isEmpty()) {
                warn(log, "skipped " + skipped.size() + " entr(ies) with names too long for tar: "
                    + String.join(", ", skipped));
            }
            int shipped = entries.size() - skipped.size();
            if (shipped <= 0) {
                info(log, "nothing to submit after skipping unrepresentable names");
                return 0;
            }
            byte[] body = Files.readAllBytes(temp);
            int status = session.http.submit(session.profile, body);
            String response = summarize(session.http.lastResponseBody());
            if (status == 200) {
                info(log, "submitted " + shipped + " entries (" + kilobytes(body.length) + " KB): HTTP "
                    + status + " " + response);
                return shipped;
            }
            warn(log, "submit failed: HTTP " + status + " " + response);
            return -1;
        } catch (Throwable t) {
            warn(log, "submit failed: " + t);
            return -1;
        } finally {
            if (temp != null) {
                try {
                    Files.deleteIfExists(temp);
                } catch (Throwable ignored) {
                    // Swallow cleanup failures.
                }
            }
        }
    }

    private static StateStore stateStore(SyncSession session) {
        try {
            Path file = SyncAgent.resolveStateFile(session.config, session.instance, SyncAgent.agentJarDir());
            return new StateStore(file, session.log);
        } catch (Throwable t) {
            return null;
        }
    }

    private static long kilobytes(long bytes) {
        return (bytes + 1023L) / 1024L;
    }

    private static String summarize(String body) {
        if (body == null || body.isEmpty()) {
            return "";
        }
        try {
            JsonValue rootValue = Json.parse(body);
            if (rootValue != null && rootValue.isObject()) {
                com.eclipsesource.json.JsonObject root = rootValue.asObject();
                StringBuilder out = new StringBuilder();
                JsonValue version = root.get("version");
                if (version != null && version.isNumber()) {
                    out.append("version=").append(version.asInt());
                }
                JsonValue accepted = root.get("accepted");
                if (accepted != null && accepted.isArray()) {
                    if (out.length() > 0) {
                        out.append(' ');
                    }
                    out.append("accepted=").append(accepted.asArray().size());
                }
                JsonValue keyLines = root.get("keyLines");
                if (keyLines != null && keyLines.isNumber()) {
                    if (out.length() > 0) {
                        out.append(' ');
                    }
                    out.append("keyLines=").append(keyLines.asInt());
                }
                if (out.length() > 0) {
                    return out.toString();
                }
            }
        } catch (Throwable ignored) {
            // Fall through to the raw (already truncated) body.
        }
        return body;
    }

    private static long currentPid() {
        try {
            return ProcessHandle.current().pid();
        } catch (Throwable t) {
            return 0L;
        }
    }

    private static void info(AgentLog log, String message) {
        if (log != null) {
            log.info(message);
        }
    }

    private static void warn(AgentLog log, String message) {
        if (log != null) {
            log.warn(message);
        }
    }
}
