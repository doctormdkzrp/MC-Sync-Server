package com.superzanti.serversync.agent;

/**
 * 一次同步的结果，供 CLI 换算退出码。
 *
 * <p>退出码约定（docs/API-V2.md §4.1）：0 成功；1 有失败项；2 配置/参数错误；3 连不上服务端。</p>
 */
public final class SyncResult {
    public static final int OK = 0;
    public static final int FAILURES = 1;
    public static final int CONFIG_ERROR = 2;
    public static final int SERVER_UNREACHABLE = 3;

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
