package com.superzanti.serversync.agent.cli;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** 加载器预设：默认清单必须覆盖契约 §4.2，且互不相同的部分要真的不同。 */
public class LoaderTest {

    @Test
    @DisplayName("The default loader generates exactly the globs the contract requires")
    void forgeMatchesContract() {
        List<String> globs = Loader.FORGE.defaultIgnoreGlobs();
        assertTrue(globs.contains("**/*.disabled"));
        assertTrue(globs.contains("**/serversync-*.jar"));
        assertTrue(globs.contains("**/*.part"));
        assertTrue(globs.contains("**/*.tmp"));
        assertTrue(globs.contains("**/*.log"));
        assertTrue(Loader.FORGE.defaultKeepGlobs().contains("mods/*.jar.disabled"));
    }

    @Test
    @DisplayName("Fabric adds its own metadata dir, vanilla drops mod-specific globs")
    void presetsDiffer() {
        assertTrue(Loader.FABRIC.defaultIgnoreGlobs().contains(".fabric/**"));
        assertFalse(Loader.VANILLA.defaultIgnoreGlobs().contains("**/*.disabled"));
        assertFalse(Loader.VANILLA.defaultIgnoreGlobs().contains(".fabric/**"));
    }

    @Test
    @DisplayName("Glob lists are copies, so a caller cannot corrupt the presets")
    void globsAreDefensiveCopies() {
        List<String> first = Loader.FORGE.defaultIgnoreGlobs();
        first.clear();
        assertFalse(Loader.FORGE.defaultIgnoreGlobs().isEmpty());
    }

    @Test
    @DisplayName("Loader names parse case-insensitively and quilt maps to fabric")
    void parseNames() {
        assertEquals(Loader.FORGE, Loader.parse("forge"));
        assertEquals(Loader.FORGE, Loader.parse("  FORGE "));
        assertEquals(Loader.NEOFORGE, Loader.parse("NeoForge"));
        assertEquals(Loader.FABRIC, Loader.parse("quilt"));
        assertNotNull(Loader.parse("vanilla"));
        assertNull(Loader.parse("unknown"));
        assertNull(Loader.parse(null));
    }
}
