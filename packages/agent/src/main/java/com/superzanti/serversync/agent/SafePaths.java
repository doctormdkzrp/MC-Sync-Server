package com.superzanti.serversync.agent;

import java.io.File;
import java.io.IOException;
import java.nio.file.FileVisitOption;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.List;

/**
 * 路径安全判定集中地。
 *
 * <p>这里只做两件事：</p>
 * <ol>
 *   <li><b>结构校验</b>：把清单里的相对路径解析到实例目录下，且不许 `..` 跑出实例（normalize + startsWith）。</li>
 *   <li><b>链接穿透防御</b>：Windows 的目录 junction 在 NIO 里 {@code isSymbolicLink()=false}、
 *       {@code isDirectory()=true}，{@code Files.walk} 会走进去。如果用户的 {@code journeymap} /
 *       {@code saves} 是指向别处（比如另一块盘）的 junction，走进去扫出来的文件会被当成
 *       「服务端没有的多余文件」删掉，而客户端没有回收站——这是不可恢复的删档事故。
 *       所以：<b>扫描时跳过一切链接目录</b>，删除前再用 {@code toRealPath()} 兜一次底。</li>
 * </ol>
 *
 * <p>注意口径：<b>扫描</b>跳过链接（不列 → 永远不会被计划成 DELETE）；
 * <b>写入</b>不跳过（用户故意把 journeymap 挪到别的盘是合法用法，写进去就是他的意愿）。</p>
 */
public final class SafePaths {

    private SafePaths() {
    }

    /**
     * 把 POSIX 相对路径解析到 root 下。越界、绝对路径、空白一律返回 null。
     * 只做结构校验，不跟随链接（用于下载/写入，允许穿过用户自己的 junction）。
     */
    public static Path resolveWithin(Path root, String relativePosixPath) {
        if (root == null || relativePosixPath == null || relativePosixPath.isEmpty()) {
            return null;
        }
        try {
            Path rootAbs = root.toAbsolutePath().normalize();
            String nativeRelative = relativePosixPath.replace('/', File.separatorChar);
            Path candidate = java.nio.file.Paths.get(nativeRelative);
            if (candidate.isAbsolute()) {
                return null;
            }
            Path resolved = rootAbs.resolve(nativeRelative).normalize();
            if (!resolved.startsWith(rootAbs)) {
                return null;
            }
            return resolved;
        } catch (Throwable t) {
            return null;
        }
    }

    /**
     * 删除专用校验：在结构校验之上，再要求「解析后的真实位置仍在实例目录内」。
     *
     * <p>这样即便清单/本地扫描在扫描与删除之间被换成了链接（TOCTOU），也不会删到实例外面。</p>
     */
    public static Path resolveForDelete(Path root, String relativePosixPath) {
        Path resolved = resolveWithin(root, relativePosixPath);
        if (resolved == null) {
            return null;
        }
        if (!isRealPathInside(root, resolved)) {
            return null;
        }
        return resolved;
    }

    /**
     * 该路径（或它最近的已存在祖先）的真实位置是否仍在 root 的真实位置之内。
     * root 或路径探测失败时保守返回 true（交给调用方其它校验），只有明确探到「在外面」才返回 false。
     */
    public static boolean isRealPathInside(Path root, Path path) {
        if (root == null || path == null) {
            return false;
        }
        try {
            Path rootAbs = root.toAbsolutePath().normalize();
            Path probe = path.toAbsolutePath().normalize();
            while (probe != null && !Files.exists(probe, LinkOption.NOFOLLOW_LINKS)) {
                probe = probe.getParent();
            }
            if (probe == null) {
                return true;
            }
            Path realProbe = probe.toRealPath();
            Path realRoot = Files.exists(rootAbs, LinkOption.NOFOLLOW_LINKS)
                ? rootAbs.toRealPath() : rootAbs;
            return startsWithCanonical(realProbe, realRoot);
        } catch (Throwable t) {
            // 探测失败（文件正在被删、权限不足）：不因此拒绝，避免把正常删除全挡掉。
            return true;
        }
    }

    /**
     * 这个路径本身是不是「会转向别处」的链接：符号链接，或者 Windows 目录 junction。
     *
     * <p>junction 判定靠 toRealPath 比对：正常目录的 real = 父目录 real + 本名；
     * 若是 junction，real 会指向目标，两者对不上。比较时忽略大小写（Windows 路径大小写不敏感，
     * 用户手写的大小写和磁盘上的真实大小写可能不同，不能因此误判成链接）。</p>
     */
    public static boolean isRedirectingPath(Path path) {
        if (path == null) {
            return false;
        }
        try {
            if (Files.isSymbolicLink(path)) {
                return true;
            }
        } catch (Throwable ignored) {
            // 继续走 toRealPath 判定。
        }
        try {
            Path abs = path.toAbsolutePath().normalize();
            if (!Files.exists(abs, LinkOption.NOFOLLOW_LINKS)) {
                return false;
            }
            Path real = abs.toRealPath();
            Path parent = abs.getParent();
            if (parent == null) {
                return !samePath(real, abs);
            }
            Path realParent = parent.toRealPath();
            Path name = abs.getFileName();
            if (name == null) {
                return !samePath(real, abs);
            }
            Path expected = realParent.resolve(name.toString());
            return !samePath(expected, real);
        } catch (Throwable t) {
            return false;
        }
    }

    /** 大小写口径：Windows 不敏感，其它平台敏感。 */
    static boolean samePath(Path a, Path b) {
        if (a == null || b == null) {
            return false;
        }
        if (a.equals(b)) {
            return true;
        }
        if (isWindows()) {
            return a.toString().equalsIgnoreCase(b.toString());
        }
        return false;
    }

    /**
     * 真实路径前缀判定。Windows 下盘符大小写可能不一致（{@code c:\} vs {@code C:\}），
     * 所以比较前先按平台口径归一，而不是直接 {@code Path.startsWith}。
     */
    static boolean startsWithCanonical(Path path, Path prefix) {
        if (path == null || prefix == null) {
            return false;
        }
        Path p = path.toAbsolutePath().normalize();
        Path base = prefix.toAbsolutePath().normalize();
        int baseCount = base.getNameCount();
        if (p.getNameCount() < baseCount) {
            return false;
        }
        for (int i = 0; i < baseCount; i++) {
            String left = p.getName(i).toString();
            String right = base.getName(i).toString();
            boolean match = isWindows() ? left.equalsIgnoreCase(right) : left.equals(right);
            if (!match) {
                return false;
            }
        }
        // 根（盘符 / UNC 前缀）也要一致，否则 D:\a 会被判成 C:\a 的子路径。
        return samePath(p.getRoot(), base.getRoot());
    }

    /**
     * 扫描一个目录（或单个文件）下的普通文件，<b>跳过一切链接目录</b>。
     * 返回的是未经实例相对化的绝对路径，调用方自己 relativize。
     */
    public static List<Path> walkRegularFiles(Path root, AgentLog log) {
        List<Path> out = new ArrayList<>();
        if (root == null) {
            return out;
        }
        try {
            if (Files.isRegularFile(root, LinkOption.NOFOLLOW_LINKS)) {
                out.add(root);
                return out;
            }
            if (!Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)) {
                return out;
            }
            Files.walkFileTree(root, EnumSet.noneOf(FileVisitOption.class), Integer.MAX_VALUE,
                new SimpleFileVisitor<Path>() {
                    @Override
                    public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                        if (samePath(dir, root)) {
                            return FileVisitResult.CONTINUE;
                        }
                        if (attrs.isSymbolicLink() || isRedirectingPath(dir)) {
                            warn(log, "跳过链接目录（不扫描、不删除）：" + dir);
                            return FileVisitResult.SKIP_SUBTREE;
                        }
                        return FileVisitResult.CONTINUE;
                    }

                    @Override
                    public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
                        if (attrs.isRegularFile() && !attrs.isSymbolicLink()) {
                            out.add(file);
                        }
                        return FileVisitResult.CONTINUE;
                    }

                    @Override
                    public FileVisitResult visitFileFailed(Path file, IOException exc) {
                        warn(log, "无法访问，已跳过：" + file);
                        return FileVisitResult.CONTINUE;
                    }
                });
        } catch (Throwable t) {
            warn(log, "目录扫描失败 " + root + "：" + t);
        }
        return out;
    }

    /**
     * 扫描目录树本身（用于清理空目录），同样跳过链接目录。
     * 返回集合包含 root 自身。
     */
    public static List<Path> walkDirectories(Path root, AgentLog log) {
        List<Path> out = new ArrayList<>();
        if (root == null || !Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)) {
            return out;
        }
        out.add(root);
        try {
            Files.walkFileTree(root, EnumSet.noneOf(FileVisitOption.class), Integer.MAX_VALUE,
                new SimpleFileVisitor<Path>() {
                    @Override
                    public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                        if (samePath(dir, root)) {
                            return FileVisitResult.CONTINUE;
                        }
                        if (attrs.isSymbolicLink() || isRedirectingPath(dir)) {
                            return FileVisitResult.SKIP_SUBTREE;
                        }
                        out.add(dir);
                        return FileVisitResult.CONTINUE;
                    }

                    @Override
                    public FileVisitResult visitFileFailed(Path file, IOException exc) {
                        return FileVisitResult.CONTINUE;
                    }
                });
        } catch (Throwable t) {
            warn(log, "目录树扫描失败 " + root + "：" + t);
        }
        return out;
    }

    static boolean isWindows() {
        try {
            return System.getProperty("os.name", "").toLowerCase().contains("win");
        } catch (Throwable t) {
            return File.separatorChar == '\\';
        }
    }

    private static void warn(AgentLog log, String message) {
        if (log != null) {
            log.warn(message);
        }
    }
}
