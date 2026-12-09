package com.superzanti.serversync.agent;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Pure planning logic, decoupled from both the network and the file system.
 *
 * Input: a set of expected manifest entries plus a snapshot of the local files
 * (relative POSIX path, size, optional sha256) for one authoritative mirror dir.
 * Output: a list of ActionEntry (Download / Delete / Skip) with reasons.
 */
public final class SyncPlanner {
    private SyncPlanner() {
    }

    public static final class LocalFile {
        public final String relPath;
        public final long size;
        public final String sha256;
        /** 本地文件的 mtime（毫秒）。未知时是 {@link #UNKNOWN_MTIME}，判定「本地更新」时不予采信。 */
        public final long mtimeMillis;

        static final long UNKNOWN_MTIME = -1L;

        public LocalFile(String relPath, long size, String sha256) {
            this(relPath, size, sha256, UNKNOWN_MTIME);
        }

        public LocalFile(String relPath, long size, String sha256, long mtimeMillis) {
            this.relPath = relPath;
            this.size = size;
            this.sha256 = sha256;
            this.mtimeMillis = mtimeMillis;
        }
    }

    /**
     * @param dirPath     the authoritative mirror directory being planned (POSIX, no trailing slash)
     * @param allFiles    every manifest file entry (all dirs); entries outside dirPath are ignored
     * @param localFiles  files currently present under dirPath
     * @param ignoreGlobs patterns that protect extra local files from deletion
     * @param keepGlobs   extra patterns that protect extra local files from deletion
     * @param hashCheck   true for a full check (compare sha256), false for a size-only quick pass
     */
    public static List<ActionEntry> plan(
        String dirPath,
        List<ManifestFile> allFiles,
        List<LocalFile> localFiles,
        List<String> ignoreGlobs,
        List<String> keepGlobs,
        boolean hashCheck) {

        return plan(dirPath, allFiles, localFiles, ignoreGlobs, keepGlobs, hashCheck, null);
    }

    /**
     * 带 config 白名单的 authoritative 规划。
     *
     * <p>{@code whitelist == null} 时行为与老版本完全一致（整目录镜像）。
     * 非 null 时（服务端下发了 configWhitelist）：</p>
     *
     * <ul>
     *   <li>清单里白名单外的文件不进计划——不下载、不覆盖；</li>
     *   <li>本地白名单外的多余文件**既不删除也不记 skip**——完全不读不写不删，
     *       连计划里都不出现（工单原话「白名单外完全不读不写不删」）。</li>
     * </ul>
     *
     * <p>白名单条目是相对 {@code dirPath} 的路径（例如 {@code GregTech/GregTech.cfg}），
     * 所以比较前要先把实例相对路径的前缀裁掉。</p>
     */
    public static List<ActionEntry> plan(
        String dirPath,
        List<ManifestFile> allFiles,
        List<LocalFile> localFiles,
        List<String> ignoreGlobs,
        List<String> keepGlobs,
        boolean hashCheck,
        List<String> whitelist) {

        List<ActionEntry> plan = new ArrayList<>();

        Map<String, LocalFile> localByPath = new LinkedHashMap<>();
        if (localFiles != null) {
            for (LocalFile local : localFiles) {
                if (local == null || local.relPath == null || local.relPath.isEmpty()) {
                    continue;
                }
                localByPath.put(local.relPath, local);
            }
        }

        // 键口径统一：本地文件是「实例相对路径」，所以清单侧也必须用 clientPath()
        // （规则把文件映射到本地别的位置时，clientPath 才是它的落地位置）。
        // 以前这里用 file.path（仓库相对路径），一旦 localPath 与仓库路径不同，
        // 同一个文件在两侧就是两个不同的键——结果每次都判「缺失」重下，
        // 真正缺的却不补，本地已有的还被当成多余文件删掉。
        Map<String, ManifestFile> expectedByPath = new LinkedHashMap<>();
        Set<String> serverOwnedPaths = new LinkedHashSet<>();
        if (allFiles != null) {
            for (ManifestFile file : allFiles) {
                if (file == null) {
                    continue;
                }
                String key = file.clientPath();
                if (key == null || key.isEmpty()) {
                    continue;
                }
                if (file.isServerOwned()) {
                    serverOwnedPaths.add(key);
                    continue;
                }
                if (dirPath != null && !dirPath.equals(file.dir)) {
                    continue;
                }
                if (whitelist != null && !ConfigWhitelist.matchesAny(whitelist, whitelistRel(dirPath, key))) {
                    continue;
                }
                expectedByPath.put(key, file);
            }
        }

        for (Map.Entry<String, ManifestFile> expectedEntry : expectedByPath.entrySet()) {
            String key = expectedEntry.getKey();
            ManifestFile expected = expectedEntry.getValue();
            LocalFile local = localByPath.get(key);
            if (local == null) {
                plan.add(downloadFor(key, expected, "missing"));
            } else if (hashCheck) {
                if (local.sha256 != null && !local.sha256.isEmpty()
                    && expected.sha256 != null && !expected.sha256.isEmpty()
                    && local.sha256.equalsIgnoreCase(expected.sha256)) {
                    plan.add(ActionEntry.skip(key, "up-to-date"));
                } else {
                    plan.add(downloadFor(key, expected, "hash-mismatch"));
                }
            } else {
                if (local.size == expected.size) {
                    plan.add(ActionEntry.skip(key, "up-to-date"));
                } else {
                    plan.add(downloadFor(key, expected, "size-mismatch"));
                }
            }
        }

        if (localFiles != null) {
            for (LocalFile local : localFiles) {
                if (local == null || local.relPath == null || local.relPath.isEmpty()) {
                    continue;
                }
                if (expectedByPath.containsKey(local.relPath)) {
                    continue;
                }
                if (serverOwnedPaths.contains(local.relPath)) {
                    // Server-only file: never download it, and never delete a local copy because of it.
                    continue;
                }
                if (whitelist != null) {
                    String whitelistPath = whitelistRel(dirPath, local.relPath);
                    if (!ConfigWhitelist.matchesAny(whitelist, whitelistPath)) {
                        // 白名单外：不删、不记、当它不存在（工单要求「完全不读不写不删」）。
                        continue;
                    }
                    // 白名单内、库里没有这份：工单明确「不删除」，只留一条跳过记录，
                    // 由调用方打 WARN「库中无此白名单文件」。
                    plan.add(ActionEntry.skip(local.relPath, "server-missing"));
                    continue;
                }
                if (GlobMatch.matchesAny(local.relPath, ignoreGlobs) || GlobMatch.matchesAny(local.relPath, keepGlobs)) {
                    plan.add(ActionEntry.skip(local.relPath, "ignored"));
                } else {
                    plan.add(ActionEntry.delete(local.relPath, dirPath, "extra"));
                }
            }
        }

        return plan;
    }

    /**
     * 把实例相对路径裁成「相对规则目录」的路径，供白名单比较用。
     * 例如 dirPath=config、key=config/GregTech/GregTech.cfg → GregTech/GregTech.cfg。
     */
    static String whitelistRel(String dirPath, String instanceRelativePath) {
        if (instanceRelativePath == null) {
            return "";
        }
        if (dirPath == null || dirPath.isEmpty()) {
            return instanceRelativePath;
        }
        String prefix = dirPath.endsWith("/") ? dirPath : dirPath + "/";
        if (instanceRelativePath.startsWith(prefix)) {
            return instanceRelativePath.substring(prefix.length());
        }
        return instanceRelativePath;
    }

    /**
     * 下载动作：落地路径用客户端相对路径；仓库路径与它不同时一并带上，供下载 URL 使用。
     */
    private static ActionEntry downloadFor(String clientPath, ManifestFile expected, String reason) {
        String remote = expected.path;
        if (remote == null || remote.isEmpty() || remote.equals(clientPath)) {
            return ActionEntry.download(clientPath, expected.dir, reason, expected.sha256, expected.size);
        }
        return ActionEntry.download(clientPath, remote, expected.dir, reason, expected.sha256, expected.size);
    }

    /**
     * Plan a union rule (journeymap / schematics): server wins conflicts, local
     * extras are never deleted (they are submitted on exit). Keys are the
     * client-instance-relative paths so the caller can resolve them in place.
     */
    public static List<ActionEntry> planUnion(
        String rulePath,
        List<ManifestFile> allFiles,
        List<LocalFile> localFiles) {
        // 没给 baseline：判不了「本地更新」，保持老口径（冲突一律 server-wins）。
        return planUnion(rulePath, allFiles, localFiles, null, 0L);
    }

    /**
     * 带「本地更新」判定的 union 规划。
     *
     * <p>判定只用本地可信证据（上轮 baseline + 本轮启动时间），不引入清单时间戳：
     * 服务端各机器时钟不一致，靠时间戳判新旧在 2026-10-13 已定过口径 —— 不做。</p>
     *
     * @param baseline         上轮同步时服务端拥有的文件（实例相对路径 → sha256）；null 表示不判本地更新
     * @param startedAtMillis  本轮启动时间；本地 mtime 晚于它说明是本机这局退出时才写的
     */
    public static List<ActionEntry> planUnion(
        String rulePath,
        List<ManifestFile> allFiles,
        List<LocalFile> localFiles,
        Map<String, String> baseline,
        long startedAtMillis) {

        List<ActionEntry> plan = new ArrayList<>();

        Map<String, LocalFile> localByPath = new LinkedHashMap<>();
        if (localFiles != null) {
            for (LocalFile local : localFiles) {
                if (local == null || local.relPath == null || local.relPath.isEmpty()) {
                    continue;
                }
                localByPath.put(local.relPath, local);
            }
        }

        Map<String, ManifestFile> expectedByPath = new LinkedHashMap<>();
        Set<String> serverOwnedPaths = new LinkedHashSet<>();
        if (allFiles != null) {
            for (ManifestFile file : allFiles) {
                if (file == null) {
                    continue;
                }
                if (rulePath != null && !rulePath.equals(file.dir)) {
                    continue;
                }
                String key = file.clientPath();
                if (file.isServerOwned()) {
                    if (key != null && !key.isEmpty()) {
                        serverOwnedPaths.add(key);
                    }
                    continue;
                }
                if (key == null || key.isEmpty()) {
                    continue;
                }
                expectedByPath.put(key, file);
            }
        }

        for (Map.Entry<String, ManifestFile> expectedEntry : expectedByPath.entrySet()) {
            String key = expectedEntry.getKey();
            ManifestFile expected = expectedEntry.getValue();
            LocalFile local = localByPath.get(key);
            if (local == null) {
                plan.add(ActionEntry.download(key, expected.path, rulePath, "missing", expected.sha256, expected.size));
            } else if (local.sha256 == null || local.sha256.isEmpty()
                || !local.sha256.equalsIgnoreCase(expected.sha256)) {
                if (isLocalNewer(key, local, baseline, startedAtMillis)) {
                    // 本地这份是这局刚玩出来的（服务端还没见过，或比本轮启动更新）：
                    // 保住本地，留给退出时上传，别被服务端的旧版盖掉。
                    plan.add(ActionEntry.skip(key, "local-newer"));
                } else {
                    plan.add(ActionEntry.download(key, expected.path, rulePath, "server-wins",
                        expected.sha256, expected.size));
                }
            } else {
                plan.add(ActionEntry.skip(key, "up-to-date"));
            }
        }

        for (LocalFile local : localByPath.values()) {
            if (expectedByPath.containsKey(local.relPath) || serverOwnedPaths.contains(local.relPath)) {
                continue;
            }
            plan.add(ActionEntry.skip(local.relPath, "local-only"));
        }

        return plan;
    }

    /**
     * 「本地这份比服务端新」的判定：baseline 里没有这条路径（服务端没见过 → 本地新增），
     * 或者本地 mtime 晚于本轮启动时间（本机上一局退出时才写的）。
     */
    private static boolean isLocalNewer(
        String key, LocalFile local, Map<String, String> baseline, long startedAtMillis) {

        if (baseline == null) {
            return false;
        }
        if (!baseline.containsKey(key)) {
            return true;
        }
        long mtime = local.mtimeMillis;
        return mtime > 0L && startedAtMillis > 0L && mtime > startedAtMillis;
    }
}
