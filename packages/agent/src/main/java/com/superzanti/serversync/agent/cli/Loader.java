package com.superzanti.serversync.agent.cli;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;

/**
 * 模组加载器预设：决定 {@code init} 生成的默认忽略 / 保留清单。
 *
 * <p>为什么需要这个：不同加载器的实例目录里，「不该同步、也不该被当多余文件删掉」的东西
 * 不完全一样。Forge（默认）就是 docs/API-V2.md §4.2 里那份契约清单；Fabric 多了
 * {@code .fabric/} 和 {@code *.jar.bak}；原版没有 mods 里的 {@code *.disabled} 概念。
 * 给一套通用清单会漏，给全部又会让玩家以为同步坏了。所以按加载器给合理默认，
 * 玩家仍可手改 JSON 覆盖。</p>
 *
 * <p>这些 glob 只影响「权威镜像目录里哪些本地额外文件不删」和「并集目录里哪些文件不上交」，
 * 不影响服务端清单要求的文件——清单说要有，就必须有。</p>
 */
public enum Loader {
    /** 默认。清单严格等于契约 §4.2，GTNH 开箱即用。 */
    FORGE("forge", "Forge", Arrays.asList(
        "**/*.disabled", "**/serversync-*.jar", "**/*.part", "**/*.tmp", "**/*.log")),

    FABRIC("fabric", "Fabric", Arrays.asList(
        "**/*.disabled", "**/serversync-*.jar", "**/*.part", "**/*.tmp", "**/*.log",
        "**/*.jar.bak", ".fabric/**")),

    NEOFORGE("neoforge", "NeoForge", Arrays.asList(
        "**/*.disabled", "**/serversync-*.jar", "**/*.part", "**/*.tmp", "**/*.log",
        "**/*.jar.bak")),

    VANILLA("vanilla", "Vanilla", Arrays.asList(
        "**/serversync-*.jar", "**/*.part", "**/*.tmp", "**/*.log"));

    /** 命令行里用的名字。 */
    public final String id;
    /** 给人看的名字。 */
    public final String display;
    private final List<String> ignoreGlobs;

    Loader(String id, String display, List<String> ignoreGlobs) {
        this.id = id;
        this.display = display;
        this.ignoreGlobs = ignoreGlobs;
    }

    /** 默认忽略清单（防御性拷贝，调用方改了也不会污染枚举）。 */
    public List<String> defaultIgnoreGlobs() {
        return new ArrayList<>(ignoreGlobs);
    }

    /**
     * 默认保留清单：这些文件即使服务端清单里没有，也不删。
     * 现在只有「被禁用的 mod」是各加载器通用的一条。
     */
    public List<String> defaultKeepGlobs() {
        return new ArrayList<>(Arrays.asList("mods/*.jar.disabled"));
    }

    /** 解析命令行取值；不认识返回 null（由调用方报错）。大小写不敏感。 */
    public static Loader parse(String token) {
        if (token == null) {
            return null;
        }
        String value = token.trim().toLowerCase(Locale.ROOT);
        for (Loader loader : values()) {
            if (loader.id.equals(value)) {
                return loader;
            }
        }
        // 常见写法兜底：quilt 当 fabric 处理（模组格式兼容）。
        if ("quilt".equals(value)) {
            return FABRIC;
        }
        return null;
    }
}
