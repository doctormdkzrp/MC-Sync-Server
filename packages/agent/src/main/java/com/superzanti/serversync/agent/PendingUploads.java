package com.superzanti.serversync.agent;

import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 启动前上传「上次会话改过的个人数据」（WO-10）。
 *
 * <p>为什么搬到这里做：退出时上传赶在 JVM 关闭路径上，玩家点退出后进程几秒内就没了，
 * 网络一抖就丢；而下次启动时玩家还在看加载界面，时间宽裕得多。所以口径改成：
 * 退出时照旧尽力传，<b>启动时再按 mtime 兜底补传</b>。</p>
 *
 * <p>乙类范围以清单规则为准（{@code perAccount: true} 或 {@code mode: union}），
 * 也就是 {@link SyncSession#keyRules} 与 {@link SyncSession#unionRules} 覆盖的文件。
 * 判定只看 mtime：晚于 {@code lastUploadedAt} 就该传；0 表示从没传过，首次全传。</p>
 *
 * <p>上传失败只 WARN，不改退出码：它不阻断启动。协议完全复用
 * {@link Submitter#submitEntries}，服务端一行不用改。</p>
 */
public final class PendingUploads {
    private PendingUploads() {
    }

    /** 一次「启动前上传」的结果。 */
    public static final class Result {
        /** 这次是否真的跑了（dryRun / 没有会话时不跑）。 */
        public boolean executed;
        public int uploaded;
        public int failed;
        /** 本次之后应写进 state 的 lastUploadedAt；0 表示没变。 */
        public long lastUploadedAt;
    }

    /**
     * 找出待上传文件并上传。
     *
     * @param session    本轮会话（提供规则、实例目录、http）
     * @param stateStore 成功时写回 lastUploadedAt；可为 null（只传不记）
     * @param state      state.json 的内容；可为 null
     */
    public static Result run(SyncSession session, StateStore stateStore, StateStore.State state, AgentLog log) {
        Result result = new Result();
        if (session == null || state == null) {
            return result;
        }
        if (session.config != null && session.config.dryRun) {
            info(log, "[dryRun] would upload personal files changed since last session, skipped");
            return result;
        }
        result.executed = true;

        long since = state.lastUploadedAt;
        Map<String, Path> candidates = collectCandidates(session, since, log);
        if (candidates.isEmpty()) {
            info(log, "nothing to upload (no personal file newer than last upload)");
            return result;
        }

        List<TarGzWriter.Entry> entries = new ArrayList<>();
        long newestUploadedMtime = 0L;
        List<String> unreadable = new ArrayList<>();
        for (Map.Entry<String, Path> candidate : candidates.entrySet()) {
            String rel = candidate.getKey();
            Path file = candidate.getValue();
            try {
                byte[] data = Files.readAllBytes(file);
                entries.add(new TarGzWriter.Entry(rel, data));
                long mtime = Files.getLastModifiedTime(file, LinkOption.NOFOLLOW_LINKS).toMillis();
                if (mtime > newestUploadedMtime) {
                    newestUploadedMtime = mtime;
                }
            } catch (Throwable t) {
                unreadable.add(rel);
                warn(log, "读取待上传文件失败：" + rel + "（" + t + "）");
            }
        }
        result.failed = unreadable.size();
        if (entries.isEmpty()) {
            warn(log, "upload pending: " + unreadable.size() + " 个文件读不出来，本次没有可上传内容");
            return result;
        }

        int shipped = Submitter.submitEntries(session, entries, log);
        if (shipped < 0) {
            result.failed = candidates.size();
            warn(log, "upload pending failed: " + candidates.size() + " 个文件没传上去（不影响本次同步与退出码）");
            return result;
        }
        result.uploaded = shipped;
        // 全成功按「现在」记账；有读失败就记到最后一个成功上传文件的 mtime，
        // 这样失败的那几个下次还会被 mtime > lastUploadedAt 捞出来重试。
        long stamp = result.failed > 0
            ? newestUploadedMtime
            : System.currentTimeMillis();
        if (stamp > 0L) {
            result.lastUploadedAt = stamp;
            state.lastUploadedAt = stamp;
            if (stateStore != null) {
                stateStore.write(state);
            }
        }
        info(log, "uploaded " + result.uploaded + " personal file(s) from last session"
            + (result.failed > 0 ? ", " + result.failed + " failed" : ""));
        return result;
    }

    /**
     * 收集「乙类文件里 mtime 晚于 since 的那些」。
     *
     * <p>只扫 keyRules 与 unionRules；本机不存在的文件自然不在里面
     * （那是下载方向，不参与上传）。同一个文件被多条规则覆盖时按 rel path 去重。</p>
     */
    static Map<String, Path> collectCandidates(SyncSession session, long since, AgentLog log) {
        Map<String, Path> candidates = new LinkedHashMap<>();
        if (session == null) {
            return candidates;
        }
        for (DirRule rule : session.keyRules) {
            if (rule == null) {
                continue;
            }
            String rel = SyncSession.localRelativePath(rule);
            Path local = SyncSession.resolveLocal(session.instance, rel);
            addIfNewer(candidates, session.instance, local, since, log);
        }
        for (DirRule rule : session.unionRules) {
            if (rule == null) {
                continue;
            }
            String relRoot = SyncSession.localRelativePath(rule);
            Path root = SyncSession.resolveLocal(session.instance, relRoot);
            if (root == null) {
                continue;
            }
            try {
                if (Files.isRegularFile(root, LinkOption.NOFOLLOW_LINKS)) {
                    addIfNewer(candidates, session.instance, root, since, log);
                    continue;
                }
                if (!Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)) {
                    continue;
                }
                for (Path file : SafePaths.walkRegularFiles(root, log)) {
                    addIfNewer(candidates, session.instance, file, since, log);
                }
            } catch (Throwable t) {
                warn(log, "待上传候选扫描失败：" + relRoot + "（" + t + "）");
            }
        }
        return candidates;
    }

    private static void addIfNewer(Map<String, Path> out, Path instance, Path file, long since, AgentLog log) {
        if (instance == null || file == null) {
            return;
        }
        try {
            if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) {
                return;
            }
            long mtime = Files.getLastModifiedTime(file, LinkOption.NOFOLLOW_LINKS).toMillis();
            if (mtime <= since) {
                return;
            }
            String rel = SyncSession.toPosix(instance.relativize(file));
            if (!rel.isEmpty()) {
                out.put(rel, file);
            }
        } catch (Throwable t) {
            warn(log, "待上传候选检查失败：" + file + "（" + t + "）");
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
