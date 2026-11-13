package com.superzanti.serversync.agent;

import java.io.File;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Executes a plan: downloads into a temp .part file, verifies the raw sha256,
 * then moves atomically into place. Deletes only files (empty dirs afterwards).
 * Downloads run on a bounded pool (downloadThreads); deletes stay sequential.
 * One transport retry per download plus one extra attempt when the hash does not
 * match, a hard time budget, and dry-run support.
 *
 * <p>安全边界：删除一律走 {@link SafePaths#resolveForDelete}，并且拒绝删除「会转向别处」的
 * 链接目标；清理空目录时跳过链接目录。写入（下载落盘）不受此限——用户把某个目录换成
 * 指向别的盘的 junction 是合法用法，往里面写正是他要的结果。</p>
 */
public class SyncRunner {
    private static final AtomicInteger DOWNLOAD_THREAD_SEQUENCE = new AtomicInteger(0);

    /** 单次下载的尝试次数（传输层重试）。 */
    private static final int TRANSPORT_ATTEMPTS = 2;
    /** 校验失败时的总轮数：先正常下，hash 不对就再下一次性。 */
    private static final int HASH_ROUNDS = 2;

    private final AgentConfig config;
    private final AgentLog log;
    private final SyncHttp http;
    private final Path instanceRoot;
    private final Path tmpRoot;
    private final long deadlineNanos;

    private final AtomicInteger downloaded = new AtomicInteger(0);
    private int deleted = 0;
    private final AtomicInteger failed = new AtomicInteger(0);

    public SyncRunner(AgentConfig config, AgentLog log, SyncHttp http, Path instanceRoot, long deadlineNanos) {
        this.config = config;
        this.log = log;
        this.http = http;
        this.instanceRoot = instanceRoot;
        this.tmpRoot = instanceRoot.resolve(".gtnh-sync-tmp");
        this.deadlineNanos = deadlineNanos;
    }

    public boolean isBudgetExceeded() {
        return System.nanoTime() - deadlineNanos > 0;
    }

    public int getDownloaded() {
        return downloaded.get();
    }

    public int getDeleted() {
        return deleted;
    }

    public int getFailed() {
        return failed.get();
    }

    public void execute(List<ActionEntry> plan) {
        if (plan == null || plan.isEmpty()) {
            return;
        }
        int threads = clampThreads(config == null ? 1 : config.downloadThreads);
        ExecutorService pool = Executors.newFixedThreadPool(threads, downloadThreadFactory());
        try {
            for (ActionEntry entry : plan) {
                if (isBudgetExceeded()) {
                    log.warn("budget exceeded, aborting");
                    break;
                }
                if (entry.action == EAction.DOWNLOAD) {
                    pool.execute(() -> doDownload(entry));
                } else if (entry.action == EAction.DELETE) {
                    doDelete(entry);
                }
                // SKIP: nothing to do.
            }
        } finally {
            pool.shutdown();
            awaitPool(pool);
        }
    }

    /**
     * 等下载池收尾。超时后必须 {@code shutdownNow()} 把还在跑的请求打断——
     * 否则那些线程会继续抓着连接、继续写 .part，等到 cleanupTemp 时又在动同一批文件；
     * 更糟的是 JVM 退出时它们还在跑。打断之后仍再等一小会儿，让线程真正落地。
     */
    private void awaitPool(ExecutorService pool) {
        long readTimeout = config == null ? 0L : config.readTimeoutSeconds;
        long waitSeconds = Math.max(5L, readTimeout * 2L + 5L);
        try {
            if (!pool.awaitTermination(waitSeconds, TimeUnit.SECONDS)) {
                List<Runnable> pending = pool.shutdownNow();
                log.warn("download pool did not drain within " + waitSeconds + "s, cancelled "
                    + pending.size() + " queued task(s)");
                if (!pool.awaitTermination(5L, TimeUnit.SECONDS)) {
                    log.warn("download pool still busy after cancellation, moving on");
                }
            }
        } catch (InterruptedException interrupted) {
            pool.shutdownNow();
            Thread.currentThread().interrupt();
        }
    }

    private static int clampThreads(int value) {
        if (value <= 0) {
            return 1;
        }
        return Math.min(value, 16);
    }

    private static ThreadFactory downloadThreadFactory() {
        return runnable -> {
            Thread thread = new Thread(runnable,
                "gtnh-sync-dl-" + DOWNLOAD_THREAD_SEQUENCE.incrementAndGet());
            thread.setDaemon(true);
            return thread;
        };
    }

    private void doDownload(ActionEntry entry) {
        // 写入允许穿过用户自己的目录链接，只做结构校验。
        Path target = SafePaths.resolveWithin(instanceRoot, entry.path);
        if (target == null) {
            log.warn("refusing unsafe path: " + entry.path);
            failed.incrementAndGet();
            return;
        }
        if (config.dryRun) {
            log.info("[dryRun] would download " + entry.path + " (" + entry.reason + ")");
            return;
        }

        String remotePath = entry.remotePath == null || entry.remotePath.isEmpty()
            ? entry.path : entry.remotePath;
        Path part = tmpRoot.resolve(entry.path.replace('/', File.separatorChar) + ".part");

        // 第一轮：正常下载一次（传输失败再重试一次）。
        // 第二轮：只在「下载成功但 sha256 不对」时发生——服务端可能在传输中换了文件，
        // 直接放弃会让客户端永久缺这个文件（下次还会撞同样的镜像），所以必须重下一次。
        boolean mismatch = false;
        for (int round = 0; round < HASH_ROUNDS; round++) {
            if (isBudgetExceeded()) {
                deleteQuietly(part);
                failed.incrementAndGet();
                log.warn("budget exceeded while downloading " + entry.path);
                return;
            }
            if (mismatch) {
                log.warn("hash mismatch for " + entry.path + ", re-downloading once");
            }
            boolean ok = false;
            for (int attempt = 0; attempt < TRANSPORT_ATTEMPTS && !ok; attempt++) {
                ok = attemptDownload(remotePath, part);
            }
            if (!ok) {
                deleteQuietly(part);
                failed.incrementAndGet();
                log.warn("giving up on " + entry.path + " after " + TRANSPORT_ATTEMPTS + " attempt(s)");
                return;
            }

            String actual;
            try {
                actual = HashUtil.sha256Hex(part);
            } catch (Throwable t) {
                deleteQuietly(part);
                failed.incrementAndGet();
                log.warn("hash failed for " + entry.path + ": " + t);
                return;
            }
            if (actual != null && actual.equalsIgnoreCase(entry.sha256)) {
                try {
                    Path parent = target.getParent();
                    if (parent != null) {
                        Files.createDirectories(parent);
                    }
                    moveIntoPlace(part, target);
                    downloaded.incrementAndGet();
                    log.info("downloaded " + entry.path);
                    return;
                } catch (Throwable t) {
                    deleteQuietly(part);
                    failed.incrementAndGet();
                    log.warn("move failed for " + entry.path + ": " + t);
                    return;
                }
            }
            // 校验不通过：丢掉半成品，进下一轮（还有轮次就重下，否则收工）。
            deleteQuietly(part);
            mismatch = true;
        }
        failed.incrementAndGet();
        log.warn("hash still mismatched after re-download, skipped " + entry.path
            + " (expected " + entry.sha256 + ")");
    }

    private boolean attemptDownload(String relativePath, Path part) {
        try {
            if (Files.exists(part, LinkOption.NOFOLLOW_LINKS)) {
                Files.deleteIfExists(part);
            }
            return http.download(relativePath, part);
        } catch (Throwable t) {
            log.warn("download attempt failed for " + relativePath + ": " + t);
            return false;
        }
    }

    private void moveIntoPlace(Path part, Path target) throws Exception {
        try {
            Files.move(part, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (AtomicMoveNotSupportedException notAtomic) {
            Files.move(part, target, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private void doDelete(ActionEntry entry) {
        // 删除比写入严格：结构校验 + 真实路径必须仍在实例内。
        Path target = SafePaths.resolveForDelete(instanceRoot, entry.path);
        if (target == null) {
            log.warn("refusing unsafe delete: " + entry.path);
            return;
        }
        if (config.dryRun) {
            log.info("[dryRun] would delete " + entry.path);
            return;
        }
        try {
            if (Files.isDirectory(target, LinkOption.NOFOLLOW_LINKS)) {
                // Never delete directories here; only files.
                log.warn("skipping directory delete: " + entry.path);
                return;
            }
            if (SafePaths.isRedirectingPath(target)) {
                // 目标本身是链接（文件符号链接，或指向别处的 junction）：删它就是删别人家的东西。
                log.warn("跳过链接目标（不删除）：" + entry.path);
                return;
            }
            if (Files.deleteIfExists(target)) {
                deleted++;
                log.info("deleted " + entry.path);
            }
        } catch (Throwable t) {
            log.warn("delete failed for " + entry.path + ": " + t);
        }
    }

    /**
     * Delete empty directories inside the given authoritative dir only.
     * The root itself and anything outside it are never touched; linked
     * directories are skipped entirely.
     */
    public void cleanupEmptyDirs(Path dirRoot) {
        if (config.dryRun || dirRoot == null || !Files.isDirectory(dirRoot, LinkOption.NOFOLLOW_LINKS)) {
            return;
        }
        List<Path> dirs = SafePaths.walkDirectories(dirRoot, log);
        dirs.sort(Comparator.comparingInt((Path p) -> p.getNameCount()).reversed());
        for (Path dir : dirs) {
            if (SafePaths.samePath(dir, dirRoot)) {
                continue;
            }
            try {
                if (SafePaths.isRedirectingPath(dir)) {
                    continue;
                }
                if (isEmptyDir(dir)) {
                    Files.deleteIfExists(dir);
                }
            } catch (Throwable ignored) {
                // Not empty or in use; leave it.
            }
        }
    }

    private static boolean isEmptyDir(Path dir) throws java.io.IOException {
        try (java.util.stream.Stream<Path> children = Files.list(dir)) {
            return !children.findAny().isPresent();
        }
    }

    /**
     * Delete the download scratch directory leave-behinds at the end of a round:
     * residual .part files first, then empty directories bottom-up, and finally
     * .gtnh-sync-tmp itself if the whole tree became empty. Only ever touches
     * tmpRoot; nothing else in the instance is affected.
     */
    public void cleanupTemp() {
        if (config.dryRun || tmpRoot == null || !Files.isDirectory(tmpRoot, LinkOption.NOFOLLOW_LINKS)) {
            return;
        }
        List<Path> files = SafePaths.walkRegularFiles(tmpRoot, log);
        for (Path path : files) {
            try {
                Path name = path.getFileName();
                if (name != null && name.toString().endsWith(".part")) {
                    Files.deleteIfExists(path);
                }
            } catch (Throwable ignored) {
                // Leave it for next time.
            }
        }
        List<Path> dirs = SafePaths.walkDirectories(tmpRoot, log);
        dirs.sort(Comparator.comparingInt((Path p) -> p.getNameCount()).reversed());
        for (Path dir : dirs) {
            try {
                if (SafePaths.isRedirectingPath(dir)) {
                    continue;
                }
                if (isEmptyDir(dir)) {
                    Files.deleteIfExists(dir);
                }
            } catch (Throwable ignored) {
                // Not empty or in use; leave it.
            }
        }
    }

    private void deleteQuietly(Path path) {
        try {
            if (path != null) {
                Files.deleteIfExists(path);
            }
        } catch (Throwable ignored) {
            // Swallow.
        }
    }
}
