package com.superzanti.serversync.agent;

import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 链接穿透防御的回归测试。
 *
 * <p>这组用例的存在理由：Windows 的目录 junction 在 NIO 里 {@code isSymbolicLink()=false}、
 * {@code isDirectory()=true}，{@code Files.walk} 会走进去。玩家的 {@code journeymap} 一旦是
 * 指向别的盘的 junction，被走进去的文件就会被当成「服务端没有的多余文件」删掉，且没有回收站。</p>
 */
public class SafePathsTest {

    private static Path write(Path file, String content) throws Exception {
        Files.createDirectories(file.getParent());
        Files.write(file, content.getBytes(StandardCharsets.UTF_8));
        return file;
    }

    /** 建目录链接（junction）。Windows 用 mklink /J，其它平台退化成符号链接。 */
    private static boolean linkDir(Path link, Path target) {
        try {
            if (SafePaths.isWindows()) {
                Process process = new ProcessBuilder("cmd", "/c", "mklink", "/J",
                    link.toAbsolutePath().toString(), target.toAbsolutePath().toString())
                    .redirectErrorStream(true).start();
                process.waitFor();
                return Files.isDirectory(link);
            }
            Files.createSymbolicLink(link, target.toAbsolutePath());
            return Files.isDirectory(link, java.nio.file.LinkOption.NOFOLLOW_LINKS);
        } catch (Throwable t) {
            return false;
        }
    }

    @Test
    @DisplayName("Resolve keeps paths inside the instance")
    void resolveWithinAcceptsNormalPaths(@TempDir Path instance) {
        Path resolved = SafePaths.resolveWithin(instance, "journeymap/data/mp/a.png");
        assertNotNull(resolved);
        assertEquals(instance.resolve("journeymap").resolve("data").resolve("mp").resolve("a.png"), resolved);
    }

    @Test
    @DisplayName("Absolute or escaping paths are refused")
    void resolveWithinRejectsEscapes(@TempDir Path instance) {
        assertNull(SafePaths.resolveWithin(instance, "../outside.txt"));
        assertNull(SafePaths.resolveWithin(instance, "a/../../outside.txt"));
        assertNull(SafePaths.resolveWithin(instance, ""));
        assertNull(SafePaths.resolveWithin(instance, null));

        // 绝对路径要按本平台的口径验：Unix 上 "C:\Windows\win.ini" 只是个普通文件名，
        // 不是绝对路径，拿它断言「必须拒绝」在 Linux CI 上必然失败。
        Path outside = instance.getRoot().resolve("etc").resolve("passwd");
        assertNull(SafePaths.resolveWithin(instance, outside.toString()));

        if (SafePaths.isWindows()) {
            assertNull(SafePaths.resolveWithin(instance, "C:\\Windows\\win.ini"));
            assertNull(SafePaths.resolveWithin(instance, "D:\\outside.txt"));
        }
    }

    @Test
    @DisplayName("A plain directory is not treated as a link")
    void plainDirectoryIsNotRedirecting(@TempDir Path instance) throws Exception {
        Path dir = instance.resolve("journeymap");
        Files.createDirectories(dir);
        assertFalse(SafePaths.isRedirectingPath(dir));
        Path file = write(dir.resolve("a.png"), "x");
        assertFalse(SafePaths.isRedirectingPath(file));
    }

    @Test
    @DisplayName("A directory junction is detected as a link")
    void junctionIsDetected(@TempDir Path instance, @TempDir Path elsewhere) throws Exception {
        write(elsewhere.resolve("data/kept.png"), "player data");
        Path link = instance.resolve("journeymap");
        Assumptions.assumeTrue(linkDir(link, elsewhere), "本机不允许创建目录链接，跳过");
        assertTrue(SafePaths.isRedirectingPath(link));
    }

    @Test
    @DisplayName("The scan never descends into a linked directory")
    void walkSkipsLinkedDirectory(@TempDir Path instance, @TempDir Path elsewhere) throws Exception {
        write(instance.resolve("mods/plain.jar"), "mod");
        write(elsewhere.resolve("data/kept.png"), "player data");
        Path link = instance.resolve("journeymap");
        Assumptions.assumeTrue(linkDir(link, elsewhere), "本机不允许创建目录链接，跳过");

        List<Path> files = SafePaths.walkRegularFiles(instance, null);
        assertEquals(1, files.size(), "只应扫到 mods/plain.jar，链接目录里的文件不能被列出来：" + files);
        assertTrue(files.get(0).endsWith(instance.resolve("mods/plain.jar")));

        List<Path> dirs = SafePaths.walkDirectories(instance, null);
        assertFalse(dirs.contains(link), "链接目录不能进清理空目录的候选集：" + dirs);
    }

    @Test
    @DisplayName("Deleting through a linked directory is refused")
    void resolveForDeleteRefusesLinkedTarget(@TempDir Path instance, @TempDir Path elsewhere) throws Exception {
        Path victim = write(elsewhere.resolve("data/kept.png"), "player data");
        Path link = instance.resolve("journeymap");
        Assumptions.assumeTrue(linkDir(link, elsewhere), "本机不允许创建目录链接，跳过");

        // 结构上 `journeymap/data/kept.png` 在实例目录里，但真实位置在别处。
        assertNull(SafePaths.resolveForDelete(instance, "journeymap/data/kept.png"));
        assertTrue(Files.isRegularFile(victim), "别处的文件必须还在");
    }

    @Test
    @DisplayName("Deleting a normal file inside the instance is allowed")
    void resolveForDeleteAllowsNormalFile(@TempDir Path instance) throws Exception {
        Path file = write(instance.resolve("mods/extra.jar"), "x");
        assertEquals(file, SafePaths.resolveForDelete(instance, "mods/extra.jar"));
        // 还不存在的文件也允许（下载前的判断路径）
        assertNotNull(SafePaths.resolveForDelete(instance, "mods/not-yet.jar"));
    }

    @Test
    @DisplayName("Scanning a single file yields exactly that file")
    void walkOnSingleFile(@TempDir Path instance) throws Exception {
        Path file = write(instance.resolve("options.txt"), "fov:0.5\n");
        List<Path> files = SafePaths.walkRegularFiles(file, null);
        assertEquals(1, files.size());
        assertEquals(file, files.get(0));
    }

    @Test
    @DisplayName("Scanning a missing path yields nothing instead of throwing")
    void walkOnMissingPath(@TempDir Path instance) {
        assertTrue(SafePaths.walkRegularFiles(instance.resolve("nope"), null).isEmpty());
        assertTrue(SafePaths.walkDirectories(instance.resolve("nope"), null).isEmpty());
        assertTrue(SafePaths.walkRegularFiles(null, null).isEmpty());
    }

    @Test
    @DisplayName("Prefix comparison follows the platform case rules")
    void startsWithCanonicalIsCaseAware() {
        if (SafePaths.isWindows()) {
            Path base = java.nio.file.Paths.get("C:\\instances\\GTNH");
            assertTrue(SafePaths.startsWithCanonical(
                java.nio.file.Paths.get("C:\\instances\\GTNH\\mods\\a.jar"), base));
            assertTrue(SafePaths.startsWithCanonical(
                java.nio.file.Paths.get("c:\\instances\\gtnh\\mods\\a.jar"), base));
            assertFalse(SafePaths.startsWithCanonical(
                java.nio.file.Paths.get("C:\\instances\\GTNH2\\a.jar"), base), "同前缀不同目录不能算子路径");
            return;
        }
        Path base = java.nio.file.Paths.get("/srv/instances/GTNH");
        assertTrue(SafePaths.startsWithCanonical(
            java.nio.file.Paths.get("/srv/instances/GTNH/mods/a.jar"), base));
        assertFalse(SafePaths.startsWithCanonical(
            java.nio.file.Paths.get("/srv/instances/GTNH2/a.jar"), base), "同前缀不同目录不能算子路径");
        assertFalse(SafePaths.startsWithCanonical(
            java.nio.file.Paths.get("/srv/instances/gtnh/mods/a.jar"), base), "Unix 路径大小写敏感");
    }
}
