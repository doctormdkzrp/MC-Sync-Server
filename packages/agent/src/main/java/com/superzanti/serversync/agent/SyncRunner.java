package com.superzanti.serversync.agent;

import java.io.File;
import java.io.IOException;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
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
 * <p>删除带重试：玩家最常见的情况是「上一个 JVM 还没退干净」「启动器占着 jar」，
 * 隔 200ms 再试一次基本就成了；连试 3 次还不行才认定被占用，记进
 * {@link #getBlocked()}，并把同一 rel path 的下载一并跳过——旧 jar 删不掉又覆盖
 * 上去，等于把一个来路不明的文件放进 mods，比不同步更糟。</p>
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

    /** 删一个文件的默认总尝试次数（含首次）。 */
    static final int DEFAULT_DELETE_ATTEMPTS = 3;
    /** 两次删除尝试之间的默认间隔。 */
    static final long DEFAULT_DELETE_RETRY_SLEEP_MILLIS = 200L;

    /** 真正执行删除的动作，抽成接口是为了让「删除必然失败」这种场景能在单测里稳定复现。 */
    interface FileDeleter {
        boolean delete(Path path) throws IOException;
    }

    /**
     * 动作级回调，供 {@link SyncReport} 收集「这轮到底动了什么」。
     *
     * <p>为空实现时行为与之前完全一致——premain 与老的 CLI 都不传 observer。
     * 下载是并发执行的，实现方自己要保证线程安全。</p>
     */
    public interface Observer {
        default void onDownloaded(String dir, String path, String reason) {
        }

        default void onDownloadFailed(String dir, String path, String detail) {
        }

        default void onHashMismatch(String dir, String path, String expected, String actual) {
        }

        default void onDeleted(String dir, String path) {
        }

        default void onDeleteFailed(String dir, String path, String detail) {
        }
    }

    private static final Observer NO_OP_OBSERVER = new Observer() {
    };

    private final AgentConfig config;
    private final AgentLog log;
    private final SyncHttp http;
    private final Path instanceRoot;
    private final Path tmpRoot;
    private final long deadlineNanos;

    private final AtomicInteger downloaded = new AtomicInteger(0);
    private int deleted = 0;
    private final AtomicInteger failed = new AtomicInteger(0);

    /** 删除重试后仍失败的文件（rel path），供阻塞阶段决定是否拦下启动。 */
    private final List<String> blocked = Collections.synchronizedList(new ArrayList<>());
    /** 同一批计划的后续动作要能快速问一句「这个路径是不是已经删不掉了」。 */
    private final Set<String> blockedPaths = ConcurrentHashMap.newKeySet();
    /** 这一轮确认已经不存在的文件，用来把 pendingDeletes 里过期的条目摘掉。 */
    private final Set<String> deletedPaths = ConcurrentHashMap.newKeySet();

    private FileDeleter fileDeleter = Files::deleteIfExists;
    private int deleteAttempts = DEFAULT_DELETE_ATTEMPTS;
    private long deleteRetrySleepMillis = DEFAULT_DELETE_RETRY_SLEEP_MILLIS;
    private Observer observer = NO_OP_OBSERVER;

    public SyncRunner(AgentConfig config, AgentLog log, SyncHttp http, Path instanceRoot, long deadlineNanos) {
        this.config = config;
        this.log = log;
        this.http = http;
        this.instanceRoot = instanceRoot;
        this.tmpRoot = instanceRoot.resolve(".gtnh-sync-tmp");
        this.deadlineNanos = deadlineNanos;
    }

    /** 测试接缝：换成必然失败的删除实现，并把重试间隔压到 0。 */
    void setFileDeleter(FileDeleter deleter) {
        if (deleter != null) {
            this.fileDeleter = deleter;
        }
    }

    /** 测试接缝：调小重试间隔，避免用例里真的 sleep。 */
    void setDeleteRetrySleepMillis(long millis) {
        this.deleteRetrySleepMillis = Math.max(0L, millis);
    }

    /** 接受动作级回调；null 视为不要回调。 */
    public void setObserver(Observer observer) {
        this.observer = observer == null ? NO_OP_OBSERVER : observer;
    }

    /** 删除重试后仍失败的文件（rel path，按发现顺序）。 */
    public List<String> getBlocked() {
        synchronized (blocked) {
            return new ArrayList<>(blocked);
        }
    }

    /**
     * 把「这一轮之后还需要删的文件」算成下一次的 pendingDeletes：
     * 老清单里已经删掉的摘掉，没轮到的（超时）和老清单里仍删不掉的都留着，新失败的追加进来。
     */
    List<String> mergePending(List<String> previous) {
        Set<String> merged = new java.util.LinkedHashSet<>();
        if (previous != null) {
            for (String path : previous) {
                if (path != null && !path.isEmpty() && !deletedPaths.contains(path)) {
                    merged.add(path);
                }
            }
        }
        synchronized (blocked) {
            merged.addAll(blocked);
        }
        return new ArrayList<>(merged);
    }

    public boolean isBlocked(String relPath) {
        return relPath != null && blockedPaths.contains(relPath);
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
                    if (isBlocked(entry.path)) {
                        // 旧文件删不掉就别往上覆盖：保留旧 jar 最多是版本不一致，
                        // 覆盖到一个被占用的路径则会留下半截文件。
                        log.warn("skipping download of blocked path: " + entry.path);
                        continue;
                    }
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
        // 下载任务是异步提交的，等它真正跑起来时同一批删除可能已经把它标成 blocked 了。
        if (isBlocked(entry.path)) {
            log.warn("skipping download of blocked path: " + entry.path);
            return;
        }
        // 写入允许穿过用户自己的目录链接，只做结构校验。
        Path target = SafePaths.resolveWithin(instanceRoot, entry.path);
        if (target == null) {
            log.warn("refusing unsafe path: " + entry.path);
            failed.incrementAndGet();
            observer.onDownloadFailed(entry.dir, entry.path, "路径不安全，拒绝写入：" + entry.path);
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
        String lastActualHash = null;
        for (int round = 0; round < HASH_ROUNDS; round++) {
            if (isBudgetExceeded()) {
                deleteQuietly(part);
                failed.incrementAndGet();
                log.warn("budget exceeded while downloading " + entry.path);
                observer.onDownloadFailed(entry.dir, entry.path,
                    "超出本次同步的时间上限，未下载：" + entry.path);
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
                observer.onDownloadFailed(entry.dir, entry.path,
                    entry.path + " 下载失败：连接超时或服务端返回错误");
                return;
            }

            String actual;
            try {
                actual = HashUtil.sha256Hex(part);
            } catch (Throwable t) {
                deleteQuietly(part);
                failed.incrementAndGet();
                log.warn("hash failed for " + entry.path + ": " + t);
                observer.onDownloadFailed(entry.dir, entry.path, entry.path + " 校验失败：" + t);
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
                    observer.onDownloaded(entry.dir, entry.path, entry.reason);
                    return;
                } catch (Throwable t) {
                    deleteQuietly(part);
                    failed.incrementAndGet();
                    log.warn("move failed for " + entry.path + ": " + t);
                    observer.onDownloadFailed(entry.dir, entry.path, entry.path + " 落盘失败：" + t);
                    return;
                }
            }
            // 校验不通过：丢掉半成品，进下一轮（还有轮次就重下，否则收工）。
            lastActualHash = actual;
            deleteQuietly(part);
            mismatch = true;
        }
        failed.incrementAndGet();
        log.warn("hash still mismatched after re-download, skipped " + entry.path
            + " (expected " + entry.sha256 + ")");
        observer.onHashMismatch(entry.dir, entry.path, entry.sha256, lastActualHash);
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
        if (!deleteTarget(entry.dir, entry.path, target)) {
            return;
        }
        // deleteTarget 已经记了日志/计数。
    }

    /**
     * 重试删一个「上一轮没删掉」的文件：下一次启动的阻塞阶段会先调这个，
     * 那时游戏还没起来，句柄通常已经释放。成功则由调用方从 pendingDeletes 里移除。
     *
     * @return true 表示文件已不在（删掉了或本来就没有）
     */
    public boolean deletePending(String relPath) {
        if (relPath == null || relPath.isEmpty()) {
            return true;
        }
        Path target = SafePaths.resolveForDelete(instanceRoot, relPath);
        if (target == null) {
            log.warn("refusing unsafe delete: " + relPath);
            return false;
        }
        if (config.dryRun) {
            log.info("[dryRun] would delete " + relPath);
            return true;
        }
        return deleteTarget(null, relPath, target);
    }

    /** 安全检查（目录/链接）放这里，重试逻辑在 {@link #deleteWithRetry}。 */
    private boolean deleteTarget(String dir, String relPath, Path target) {
        try {
            if (Files.isDirectory(target, LinkOption.NOFOLLOW_LINKS)) {
                // Never delete directories here; only files.
                log.warn("skipping directory delete: " + relPath);
                return false;
            }
            if (SafePaths.isRedirectingPath(target)) {
                // 目标本身是链接（文件符号链接，或指向别处的 junction）：删它就是删别人家的东西。
                log.warn("跳过链接目标（不删除）：" + relPath);
                return false;
            }
        } catch (Throwable t) {
            log.warn("delete precheck failed for " + relPath + ": " + t);
            observer.onDeleteFailed(dir, relPath, relPath + " 无法删除：" + t);
            return false;
        }
        return deleteWithRetry(dir, relPath, target);
    }

    /**
     * 删文件，失败就隔一会儿再试，总共 {@link #DEFAULT_DELETE_ATTEMPTS} 次。
     * 仍然失败 = 被别的进程占着，记进 blocked 并按工单要求落一条 error 日志。
     */
    private boolean deleteWithRetry(String dir, String relPath, Path target) {
        int attempts = Math.max(1, deleteAttempts);
        Throwable last = null;
        for (int attempt = 1; attempt <= attempts; attempt++) {
            try {
                if (fileDeleter.delete(target)) {
                    deleted++;
                    deletedPaths.add(relPath);
                    blockedPaths.remove(relPath);
                    log.info("deleted " + relPath);
                    observer.onDeleted(dir, relPath);
                    return true;
                }
                // 文件本来就不在：目标已经达成，不算失败。
                deletedPaths.add(relPath);
                blockedPaths.remove(relPath);
                log.info("already absent " + relPath);
                return true;
            } catch (Throwable t) {
                last = t;
                if (attempt < attempts) {
                    log.warn("delete failed for " + relPath + " (try " + attempt + "/" + attempts + "): " + t);
                    sleepQuietly(deleteRetrySleepMillis);
                }
            }
        }
        blocked.add(relPath);
        blockedPaths.add(relPath);
        log.error("cannot delete " + relPath + " after " + attempts + " tries: " + last
            + "; queued as pendingDelete");
        // 工单要求日志里能直接搜到中文「无法删除」，英文那行保留（既有用例断言它）。
        log.error("无法删除 " + relPath + "：" + last + "（已重试 " + attempts + " 次，记入下次启动重试）");
        observer.onDeleteFailed(dir, relPath, relPath + " 无法删除：文件被占用");
        return false;
    }

    private static void sleepQuietly(long millis) {
        if (millis <= 0L) {
            return;
        }
        try {
            Thread.sleep(millis);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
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
