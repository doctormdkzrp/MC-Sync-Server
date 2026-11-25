package com.superzanti.serversync.agent;

/**
 * 一次同步的结果，供 CLI 换算退出码。
 *
 * <p>退出码约定：0 成功；1 有失败项；2 配置/参数错误；3 连不上服务端（CLI 语义）。</p>
 *
 * <p>{@link #MODS_BLOCKED} 与 {@link #SERVER_UNREACHABLE} 同为 3，但语义不同：
 * 前者是 javaagent 的 premain 在 mods 阻塞阶段发现「待删的 mod 删不掉、带着它进游戏会崩」，
 * 于是主动拦下启动；后者是 CLI {@code sync}/{@code doctor} 连不上服务端。两条路径不会同时发生
 * （CLI 不跑阻塞阶段，premain 不看 CLI 的同步结果），所以沿用同一个数字，靠上下文区分。</p>
 */
public final class SyncResult {
    public static final int OK = 0;
    public static final int FAILURES = 1;
    public static final int CONFIG_ERROR = 2;
    public static final int SERVER_UNREACHABLE = 3;
    /** mods 阻塞阶段因删除失败而拦下启动。 */
    public static final int MODS_BLOCKED = 3;

    public final int exitCode;
    public final String message;
    public final int downloaded;
    public final int deleted;
    public final int failed;
    public final long version;
    public final String profile;

    private SyncResult(int exitCode, String message, int downloaded, int deleted, int failed,
                       long version, String profile) {
        this.exitCode = exitCode;
        this.message = message == null ? "" : message;
        this.downloaded = downloaded;
        this.deleted = deleted;
        this.failed = failed;
        this.version = version;
        this.profile = profile == null ? "" : profile;
    }

    public static SyncResult of(int exitCode, String message) {
        return new SyncResult(exitCode, message, 0, 0, 0, 0L, "");
    }

    public static SyncResult done(int downloaded, int deleted, int failed, long version, String profile) {
        int code = failed > 0 ? FAILURES : OK;
        String message = failed > 0 ? "sync finished with failures" : "sync done";
        return new SyncResult(code, message, downloaded, deleted, failed, version, profile);
    }

    public boolean ok() {
        return exitCode == OK;
    }
}
