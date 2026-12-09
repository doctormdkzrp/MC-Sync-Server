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
 *
 * <p>启动前同步（{@code java -jar gtnh-sync-agent.jar sync}，WO-08）的退出码另有一套，
 * 用下面 {@code EXIT_*} 前缀的常量表达，由 {@code cli.Main} 的 sync 分支映射；
 * 上面这几个老常量一个都不改——javaagent 与 {@code doctor} 还在用它们。</p>
 */
public final class SyncResult {
    public static final int OK = 0;
    public static final int FAILURES = 1;
    public static final int CONFIG_ERROR = 2;
    public static final int SERVER_UNREACHABLE = 3;
    /** mods 阻塞阶段因删除失败而拦下启动。 */
    public static final int MODS_BLOCKED = 3;

    /** 启动前同步：mods 里的旧文件删不掉（被占用），带着它进游戏会崩，不许继续。 */
    public static final int EXIT_MODS_DELETE_FAILED = 3;
    /** 启动前同步：连不上服务端 / 拉不到清单。 */
    public static final int EXIT_CONNECT_FAILED = 4;
    /** 启动前同步：下载失败或 sha256 校验不过。 */
    public static final int EXIT_TRANSFER_FAILED = 5;
    /** 启动前同步：服务端版本低于本机已同步版本（服务端回滚了），不许继续。 */
    public static final int EXIT_SERVER_STALE = 6;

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

    /**
     * 保留 {@code base} 的计数、清单版本与实例名，只换退出码与消息。
     *
     * <p>CLI 的 {@code sync} 先用 {@link #done} 拿到真实计数，再由 {@code Main.exitCodeFor}
     * 按报告里的失败种类改成 3/4/5/6；若直接用 {@link #of} 换码，计数与版本会被清零，
     * 打印出来的 {@code version=0} 会骗人。</p>
     */
    public static SyncResult withExitCode(int exitCode, SyncResult base, String message) {
        if (base == null) {
            return of(exitCode, message);
        }
        return new SyncResult(exitCode, message, base.downloaded, base.deleted, base.failed,
                base.version, base.profile);
    }

    public boolean ok() {
        return exitCode == OK;
    }
}
