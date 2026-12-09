package com.superzanti.serversync.agent;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * 一次同步的结构化结果（WO-08）：日志、摘要和退出码判读都从这里取数。
 *
 * <p>为什么单独一个类：{@link SyncResult} 是「结果 + 退出码」，给 premain 用的，
 * 字段越少越好；而启动前同步要回答的是「这轮到底动了哪些文件、哪些失败了、为什么失败」，
 * 这些细节既不该塞进 SyncResult，也不该散在 Main 里做字符串匹配。</p>
 *
 * <p>分类口径按路径首段：{@code mods/...} 算 mods，{@code config/...} 算 config，
 * 其余（union 目录等个人数据）归 other，摘要里不占行。</p>
 *
 * <p>本类同时实现 {@link SyncRunner.Observer}：runner 每落地/失败一个动作回调一次，
 * 这里只记事实，不做任何 I/O。所有方法都是 synchronized 的——下载是多线程的。</p>
 */
public final class SyncReport implements SyncRunner.Observer {

    public static final String CATEGORY_MODS = "mods";
    public static final String CATEGORY_CONFIG = "config";
    public static final String CATEGORY_OTHER = "other";

    public static final String KIND_ADDED = "added";
    public static final String KIND_DELETED = "deleted";
    public static final String KIND_OVERWRITTEN = "overwritten";

    public static final String FAIL_CONNECT = "connect";
    public static final String FAIL_DOWNLOAD = "download";
    public static final String FAIL_HASH = "hash";
    public static final String FAIL_DELETE = "delete";
    public static final String FAIL_VERSION = "version";
    public static final String FAIL_OTHER = "other";

    /** 一条文件级变更。path 是实例相对 POSIX 路径。 */
    public static final class Change {
        public final String category;
        public final String kind;
        public final String path;
        /** 附加说明（比如 config 合并了多少个键），可为空。 */
        public final String detail;

        Change(String category, String kind, String path, String detail) {
            this.category = category;
            this.kind = kind;
            this.path = path == null ? "" : path;
            this.detail = detail == null ? "" : detail;
        }

        /** 摘要里显示的文件名（去掉目录前缀，mods/ 与 config/ 都这么显示）。 */
        public String displayName() {
            int slash = path.lastIndexOf('/');
            return slash >= 0 ? path.substring(slash + 1) : path;
        }
    }

    /** 一条 config 键级变更（WO-09 开始有内容，WO-08 先留好结构）。 */
    public static final class KeyChange {
        public final String file;
        public final String key;
        public final String oldValue;
        public final String newValue;

        public KeyChange(String file, String key, String oldValue, String newValue) {
            this.file = file == null ? "" : file;
            this.key = key == null ? "" : key;
            this.oldValue = oldValue == null ? "" : oldValue;
            this.newValue = newValue == null ? "" : newValue;
        }

        @Override
        public String toString() {
            return key + ": " + oldValue + " -> " + newValue;
        }
    }

    /** 一条失败项。detail 是给人看的一句话（含具体对象）。 */
    public static final class Failure {
        public final String kind;
        public final String path;
        public final String detail;

        Failure(String kind, String path, String detail) {
            this.kind = kind == null ? FAIL_OTHER : kind;
            this.path = path == null ? "" : path;
            this.detail = detail == null ? "" : detail;
        }
    }

    private final List<Change> changes = new ArrayList<>();
    private final List<KeyChange> keyChanges = new ArrayList<>();
    private final List<Failure> failures = new ArrayList<>();
    /** 不算失败、但值得人知道的事（例如「库中无此白名单文件」），摘要里按 WARN 记。 */
    private final List<String> warnings = new ArrayList<>();

    /** 本轮对齐到的清单版本；0 表示还没拿到。 */
    private long manifestVersion;
    /** 本轮耗时（毫秒），由调用方在同步结束后填。 */
    private long elapsedMillis;
    /** 乙类上传成功的文件数（WO-10 填，WO-08 恒为 0）。 */
    private int uploaded;
    private boolean dryRun;
    /** 启动前上传里失败（读不出来 / 没传上去）的文件数（WO-10）。 */
    private int uploadFailed;

    public synchronized void manifest(long version) {
        this.manifestVersion = version;
    }

    public synchronized long manifestVersion() {
        return manifestVersion;
    }

    public synchronized void elapsed(long millis) {
        this.elapsedMillis = Math.max(0L, millis);
    }

    public synchronized long elapsedMillis() {
        return elapsedMillis;
    }

    public synchronized void uploaded(int count) {
        this.uploaded = Math.max(0, count);
    }

    public synchronized int uploaded() {
        return uploaded;
    }

    public synchronized void uploadFailed(int count) {
        this.uploadFailed = Math.max(0, count);
    }

    public synchronized int uploadFailed() {
        return uploadFailed;
    }

    public synchronized void dryRun(boolean value) {
        this.dryRun = value;
    }

    public synchronized boolean isDryRun() {
        return dryRun;
    }

    /** 按目录首段分类；不认识的归 other。 */
    public static String categoryOf(String dir) {
        if (dir == null) {
            return CATEGORY_OTHER;
        }
        String normalized = dir.replace('\\', '/');
        if (normalized.equals("mods") || normalized.startsWith("mods/")) {
            return CATEGORY_MODS;
        }
        if (normalized.equals("config") || normalized.startsWith("config/")) {
            return CATEGORY_CONFIG;
        }
        return CATEGORY_OTHER;
    }

    /**
     * 记一次下载成功。reason 是规划器给的原因：{@code missing} 是新增，
     * 其余（{@code hash-mismatch}/{@code size-mismatch}/{@code server-wins}）是覆盖。
     */
    public synchronized void addDownloaded(String dir, String path, String reason) {
        String kind = "missing".equals(reason) ? KIND_ADDED : KIND_OVERWRITTEN;
        changes.add(new Change(categoryOf(dir), kind, path, reason));
    }

    public synchronized void addDeleted(String dir, String path) {
        changes.add(new Change(categoryOf(dir), KIND_DELETED, path, ""));
    }

    /** config 目录里按项合并（line-union）写回的文件。 */
    public synchronized void addConfigMerged(String file, int keyLines, boolean created) {
        String detail = keyLines > 0 ? keyLines + " 个配置项" : "";
        changes.add(new Change(CATEGORY_CONFIG, created ? KIND_ADDED : KIND_OVERWRITTEN, file, detail));
    }

    public synchronized void addKeyChange(String file, String key, String oldValue, String newValue) {
        keyChanges.add(new KeyChange(file, key, oldValue, newValue));
    }

    public synchronized void addFailure(String kind, String path, String detail) {
        failures.add(new Failure(kind, path, detail));
    }

    /** 记一条「不是失败但要说一声」的提示，进运行日志的 WARN 行。 */
    public synchronized void addWarning(String message) {
        if (message != null && !message.isEmpty()) {
            warnings.add(message);
        }
    }

    public synchronized List<String> warnings() {
        return Collections.unmodifiableList(new ArrayList<>(warnings));
    }

    public synchronized List<Change> changes() {
        return Collections.unmodifiableList(new ArrayList<>(changes));
    }

    public synchronized List<Change> changes(String category, String kind) {
        List<Change> out = new ArrayList<>();
        for (Change change : changes) {
            if (category != null && !category.equals(change.category)) {
                continue;
            }
            if (kind != null && !kind.equals(change.kind)) {
                continue;
            }
            out.add(change);
        }
        return out;
    }

    public synchronized List<KeyChange> keyChanges() {
        return Collections.unmodifiableList(new ArrayList<>(keyChanges));
    }

    public synchronized List<Failure> failures() {
        return Collections.unmodifiableList(new ArrayList<>(failures));
    }

    public synchronized int count(String category, String kind) {
        return changes(category, kind).size();
    }

    /** 有文件被删不掉（退出码 3 的依据）。 */
    public synchronized boolean hasDeleteFailure() {
        for (Failure failure : failures) {
            if (FAIL_DELETE.equals(failure.kind)) {
                return true;
            }
        }
        return false;
    }

    /** 有下载/校验失败（退出码 5 的依据）。 */
    public synchronized boolean hasTransferFailure() {
        for (Failure failure : failures) {
            if (FAIL_DOWNLOAD.equals(failure.kind) || FAIL_HASH.equals(failure.kind)) {
                return true;
            }
        }
        return false;
    }

    public synchronized boolean hasFailure(String kind) {
        for (Failure failure : failures) {
            if (failure.kind != null && failure.kind.equals(kind)) {
                return true;
            }
        }
        return false;
    }

    /** 这一轮有没有真的动过文件（摘要写「无变化」的依据）。 */
    public synchronized boolean hasChanges() {
        return !changes.isEmpty();
    }

    // ---- SyncRunner.Observer：runner 每落地一个动作回调一次 ----

    @Override
    public void onDownloaded(String dir, String path, String reason) {
        addDownloaded(dir, path, reason);
    }

    @Override
    public void onDownloadFailed(String dir, String path, String detail) {
        addFailure(FAIL_DOWNLOAD, path, detail);
    }

    @Override
    public void onHashMismatch(String dir, String path, String expected, String actual) {
        addFailure(FAIL_HASH, path,
            "校验不符 " + path + "：期望 " + shortHash(expected) + "，实际 " + shortHash(actual));
    }

    @Override
    public void onDeleted(String dir, String path) {
        addDeleted(dir, path);
    }

    @Override
    public void onDeleteFailed(String dir, String path, String detail) {
        addFailure(FAIL_DELETE, path, detail);
    }

    private static String shortHash(String hash) {
        if (hash == null || hash.isEmpty()) {
            return "(空)";
        }
        return hash.length() > 12 ? hash.substring(0, 8) : hash;
    }
}
