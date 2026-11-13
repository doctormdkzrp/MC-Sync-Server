package com.superzanti.serversync.agent;

import java.io.File;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Snapshot of one startup sync round handed to the JVM shutdown hook. The
 * baseline is the server's own view of the union dirs (instance-relative
 * path -> sha256 taken from the startup manifest), so the exit submitter can
 * tell local edits / local-only files apart from files the server already
 * owns. An empty baseline (server unreachable) means "upload everything".
 */
public final class SyncSession {
    private static final long RECENT_WRITE_MILLIS = 2000L;

    public final AgentConfig config;
    public final AgentLog log;
    public final SyncHttp http;
    public final Path instance;
    public final String profile;
    /** Instance-relative path -> sha256, as owned by the server at startup. */
    public final Map<String, String> baseline = new LinkedHashMap<>();
    /** When this sync round started; older union files count as the server's. */
    public long startedAtMillis = System.currentTimeMillis();
    public final List<DirRule> unionRules = new ArrayList<>();
    /** 「按项合并」（line-union）的规则，可以有多个：options.txt 之外还可能有 config 里的单个配置文件。 */
    public final List<DirRule> keyRules = new ArrayList<>();
    public int manifestVersion;

    public SyncSession(AgentConfig config, AgentLog log, SyncHttp http, Path instance, String profile) {
        this.config = config;
        this.log = log;
        this.http = http;
        this.instance = instance;
        this.profile = profile;
    }

    /**
     * Collect the entries to submit on exit: every line-union file in full (the
     * server merges it line by line), plus union files that are new or whose
     * hash differs from the startup baseline.
     *
     * <p>只跳过「刚刚写过」的文件（可能还在被游戏写）。<b>0 字节文件不再跳过</b>：
     * 玩家清空一个配置文件正是要把它同步上去的状态，跳过就永远传不上去。</p>
     */
    public static List<TarGzWriter.Entry> collectSubmissions(SyncSession s) throws Exception {
        List<TarGzWriter.Entry> entries = new ArrayList<>();
        if (s == null || s.instance == null) {
            return entries;
        }
        Set<String> added = new LinkedHashSet<>();

        for (DirRule rule : s.keyRules) {
            if (rule == null) {
                continue;
            }
            String rel = localRelativePath(rule);
            Path local = resolveLocal(s.instance, rel);
            if (local == null || !Files.isRegularFile(local, LinkOption.NOFOLLOW_LINKS)) {
                continue;
            }
            try {
                if (added.add(rel)) {
                    entries.add(new TarGzWriter.Entry(rel, Files.readAllBytes(local)));
                }
            } catch (Throwable t) {
                warn(s.log, "submit candidate failed: " + local + ": " + t);
            }
        }

        for (DirRule rule : s.unionRules) {
            if (rule == null) {
                continue;
            }
            String relRoot = localRelativePath(rule);
            Path root = resolveLocal(s.instance, relRoot);
            if (root == null) {
                continue;
            }
            // 单文件级别的 union 规则（把某个配置文件设成「每人一份」）：根就是文件本身。
            boolean singleFile = Files.isRegularFile(root, LinkOption.NOFOLLOW_LINKS);
            if (!singleFile && !Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)) {
                continue;
            }
            int skippedRecent = 0;
            // 扫描跳过链接目录，和历史提交口径一致：junction 指向的别处文件不该被传上去。
            List<Path> files = singleFile
                ? java.util.Collections.singletonList(root)
                : SafePaths.walkRegularFiles(root, s.log);
            for (Path file : files) {
                try {
                    long mtime = Files.getLastModifiedTime(file, LinkOption.NOFOLLOW_LINKS).toMillis();
                    if (System.currentTimeMillis() - mtime < RECENT_WRITE_MILLIS) {
                        skippedRecent++;
                        continue;
                    }
                    String rel = toPosix(s.instance.relativize(file));
                    String hash = HashUtil.sha256Hex(file);
                    String baselineHash;
                    synchronized (s) {
                        baselineHash = s.baseline.get(rel);
                    }
                    if (baselineHash != null && baselineHash.equalsIgnoreCase(hash)) {
                        continue;
                    }
                    if (baselineHash != null && mtime <= s.startedAtMillis) {
                        // The server already owns this path and this round did not
                        // write the local copy (e.g. a failed download): server wins.
                        continue;
                    }
                    if (added.add(rel)) {
                        entries.add(new TarGzWriter.Entry(rel, Files.readAllBytes(file)));
                    }
                } catch (Throwable t) {
                    warn(s.log, "submit candidate failed: " + file + ": " + t);
                }
            }
            if (skippedRecent > 0 && s.log != null) {
                s.log.log("DEBUG", "submit scan skipped " + skippedRecent
                    + " busy file(s) under " + relRoot);
            }
        }
        return entries;
    }

    static String localRelativePath(DirRule rule) {
        if (rule == null) {
            return "";
        }
        String path = rule.localPath;
        if (path == null || path.isEmpty()) {
            path = rule.path;
        }
        return path == null ? "" : path.replace('\\', '/');
    }

    static Path resolveLocal(Path instance, String relativePosixPath) {
        if (instance == null || relativePosixPath == null || relativePosixPath.isEmpty()) {
            return null;
        }
        return SafePaths.resolveWithin(instance, relativePosixPath);
    }

    static String toPosix(Path path) {
        return path.toString().replace(File.separatorChar, '/');
    }

    private static void warn(AgentLog log, String message) {
        if (log != null) {
            log.warn(message);
        }
    }
}
