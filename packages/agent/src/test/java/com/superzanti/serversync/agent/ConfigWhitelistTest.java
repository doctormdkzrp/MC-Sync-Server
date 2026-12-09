package com.superzanti.serversync.agent;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 与 {@code packages/server/test/whitelist.test.ts} 的纯函数部分一一对应：
 * 两边白名单口径必须一致，否则服务端预览说「白名单内」、客户端却不同步。
 */
public class ConfigWhitelistTest {

    private static List<String> list(String... entries) {
        return new ArrayList<>(Arrays.asList(entries));
    }

    @Test
    @DisplayName("单层通配 * 不跨目录")
    void wildcardDoesNotCrossDirectories() {
        assertTrue(ConfigWhitelist.whitelistMatch("IguanaTinkerTweaks/*.cfg", "IguanaTinkerTweaks/Main.cfg"));
        assertFalse(ConfigWhitelist.whitelistMatch("IguanaTinkerTweaks/*.cfg", "IguanaTinkerTweaks/sub/Main.cfg"));
        assertTrue(ConfigWhitelist.whitelistMatch("*/*.cfg", "GregTech/GregTech.cfg"));
        assertFalse(ConfigWhitelist.whitelistMatch("*/*.cfg", "GregTech/sub/x.cfg"));
    }

    @Test
    @DisplayName("精确路径大小写不敏感，段数必须一致")
    void exactPathCaseInsensitiveAndDepth() {
        assertTrue(ConfigWhitelist.whitelistMatch("GregTech/GregTech.cfg", "gregtech/gregtech.cfg"));
        assertFalse(ConfigWhitelist.whitelistMatch("GregTech/GregTech.cfg", "GregTech/GregTech.cfg.bak"));
        assertFalse(ConfigWhitelist.whitelistMatch("GregTech/GregTech.cfg", "GregTech"));
    }

    @Test
    @DisplayName("写不写 config/ 前缀都认")
    void configPrefixOptional() {
        assertTrue(ConfigWhitelist.whitelistMatch("GregTech/GregTech.cfg", "config/GregTech/GregTech.cfg"));
        assertTrue(ConfigWhitelist.whitelistMatch("config/GregTech/GregTech.cfg", "GregTech/GregTech.cfg"));
        assertTrue(ConfigWhitelist.whitelistMatch("config/GregTech/GregTech.cfg", "config/GregTech/GregTech.cfg"));
    }

    @Test
    @DisplayName("空数组 ≠ 全部同步")
    void emptyListMatchesNothing() {
        assertFalse(ConfigWhitelist.matchesAny(Collections.emptyList(), "GregTech/GregTech.cfg"));
        assertFalse(ConfigWhitelist.matchesAny(null, "GregTech/GregTech.cfg"));
        assertFalse(ConfigWhitelist.matchesAny(Collections.emptyList(), "anything"));
    }

    @Test
    @DisplayName("命中任意一条即算白名单内")
    void matchesAnyEntry() {
        List<String> whitelist = list("GregTech/GregTech.cfg", "IguanaTinkerTweaks/*.cfg");
        assertTrue(ConfigWhitelist.matchesAny(whitelist, "GregTech/GregTech.cfg"));
        assertTrue(ConfigWhitelist.matchesAny(whitelist, "IguanaTinkerTweaks/Hammer.cfg"));
        assertFalse(ConfigWhitelist.matchesAny(whitelist, "StorageDrawers.cfg"));
    }

    @Test
    @DisplayName("反斜杠归一、去重复斜杠")
    void normalizeSeparators() {
        assertTrue(ConfigWhitelist.whitelistMatch("GregTech\\GregTech.cfg", "GregTech//GregTech.cfg"));
        assertTrue(ConfigWhitelist.whitelistMatch("./GregTech/GregTech.cfg", "GregTech/GregTech.cfg"));
        assertTrue(ConfigWhitelist.whitelistMatch("/GregTech/GregTech.cfg", "GregTech/GregTech.cfg"));
    }

    @Test
    @DisplayName("根目录条目不算命中任何文件")
    void rootEntryMatchesNothing() {
        assertFalse(ConfigWhitelist.whitelistMatch("config", "GregTech/GregTech.cfg"));
        assertFalse(ConfigWhitelist.whitelistMatch("", "GregTech/GregTech.cfg"));
    }
}
