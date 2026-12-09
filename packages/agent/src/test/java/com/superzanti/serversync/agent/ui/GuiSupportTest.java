package com.superzanti.serversync.agent.ui;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.util.Locale;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** 能否弹窗的判定（WO-11）。 */
public class GuiSupportTest {

    private String originalHeadless;
    private String originalOs;
    private String originalNoGui;

    @BeforeEach
    void rememberProperties() {
        originalHeadless = System.getProperty("java.awt.headless");
        originalOs = System.getProperty("os.name");
        originalNoGui = System.getProperty(GuiSupport.NO_GUI_PROPERTY);
        // 测试 JVM 里整体关掉了弹窗（build.gradle 的 systemProperty），这里单独放开再验判定逻辑
        System.clearProperty(GuiSupport.NO_GUI_PROPERTY);
    }

    @AfterEach
    void restoreProperties() {
        restore("java.awt.headless", originalHeadless);
        restore("os.name", originalOs);
        restore(GuiSupport.NO_GUI_PROPERTY, originalNoGui);
    }

    private static void restore(String key, String value) {
        if (value == null) {
            System.clearProperty(key);
        } else {
            System.setProperty(key, value);
        }
    }

    @Test
    @DisplayName("--no-gui 一律不弹")
    void noGuiWins() {
        System.setProperty("os.name", "Windows 11");
        System.setProperty("java.awt.headless", "false");
        assertFalse(GuiSupport.canShowDialog(true));
    }

    @Test
    @DisplayName("系统属性 gtnh.sync.no-gui=true 时不弹（测试与无人值守用）")
    void systemPropertyWins() {
        System.setProperty("os.name", "Windows 11");
        System.setProperty("java.awt.headless", "false");
        System.setProperty(GuiSupport.NO_GUI_PROPERTY, "true");
        assertFalse(GuiSupport.canShowDialog(false));
    }

    @Test
    @DisplayName("java.awt.headless=true 时不弹")
    void headlessPropertyWins() {
        System.setProperty("os.name", "Windows 11");
        System.setProperty("java.awt.headless", "true");
        assertTrue(GuiSupport.isHeadless());
        assertFalse(GuiSupport.canShowDialog(false));
    }

    @Test
    @DisplayName("非 Windows 不弹（Linux / macOS 一律走 stderr）")
    void nonWindowsDoesNotPopup() {
        System.setProperty("java.awt.headless", "false");
        for (String os : Set.of("Linux", "Mac OS X", "FreeBSD")) {
            System.setProperty("os.name", os);
            assertFalse(GuiSupport.isWindows(), os);
            assertFalse(GuiSupport.canShowDialog(false), os);
        }
    }

    @Test
    @DisplayName("判定 = 不是无头 且 是 Windows")
    void decisionFollowsEnvironment() {
        System.setProperty("java.awt.headless", "false");
        System.setProperty("os.name", "Windows 11");
        assertEquals(GuiSupport.isWindows() && !GuiSupport.isHeadless(), GuiSupport.canShowDialog(false));
    }

    @Test
    @DisplayName("os.name 大小写不敏感")
    void osNameIsCaseInsensitive() {
        System.setProperty("os.name", "WINDOWS 10");
        assertTrue(GuiSupport.isWindows());
        assertEquals("windows 10", System.getProperty("os.name").toLowerCase(Locale.ROOT));
    }
}
