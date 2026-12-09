package com.superzanti.serversync.agent;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 这份用例集与 {@code packages/server/test/cfgdiff.test.ts} **语义一一对应**：
 * 两边算出来的键级差异必须一样，否则管理台预览与客户端日志会互相打脸。
 */
public class CfgDiffTest {

    private static String join(String... lines) {
        return String.join("\n", lines);
    }

    @Test
    @DisplayName("嵌套大括号段，同名键靠段路径区分")
    void nestedBraceSections() {
        String before = join("general {", "  B:enabled=true", "  I:size=4", "}", "extra {", "  I:size=8", "}");
        String after = join("general {", "  B:enabled=false", "  I:size=4", "}", "extra {", "  I:size=8", "}");
        List<CfgDiff.Change> changes = CfgDiff.diffText(before, after);
        assertNotNull(changes);
        assertEquals(1, changes.size());
        assertEquals("general.enabled", changes.get(0).key);
        assertEquals("true", changes.get(0).oldValue);
        assertEquals("false", changes.get(0).newValue);
    }

    @Test
    @DisplayName("方括号段头与点号段路径")
    void bracketSections() {
        String before = join("[general]", "B:foo=true", "[general.client]", "I:x=1");
        String after = join("[general]", "B:foo=true", "[general.client]", "I:x=2");
        List<CfgDiff.Change> changes = CfgDiff.diffText(before, after);
        assertNotNull(changes);
        assertEquals(1, changes.size());
        assertEquals("general.client", changes.get(0).section);
        assertEquals("1", changes.get(0).oldValue);
        assertEquals("2", changes.get(0).newValue);
    }

    @Test
    @DisplayName("带引号的键名要脱掉引号")
    void quotedKey() {
        List<CfgDiff.Change> changes = CfgDiff.diffText("\"bucketName\"=old", "\"bucketName\"=new");
        assertNotNull(changes);
        assertEquals(1, changes.size());
        assertEquals("bucketName", changes.get(0).key);
        assertEquals("old", changes.get(0).oldValue);
        assertEquals("new", changes.get(0).newValue);
    }

    @Test
    @DisplayName("S: 多行列表逐项比较")
    void multilineList() {
        String before = join("S:items <", "  a", "  b", ">");
        String after = join("S:items <", "  a", "  c", ">");
        List<CfgDiff.Change> changes = CfgDiff.diffText(before, after);
        assertNotNull(changes);
        assertEquals(1, changes.size());
        assertEquals("<a\nb>", changes.get(0).oldValue);
        assertEquals("<a\nc>", changes.get(0).newValue);
    }

    @Test
    @DisplayName("多行列表顺序不同算差异（不是集合）")
    void multilineListOrderMatters() {
        List<CfgDiff.Change> changes = CfgDiff.diffText("S:items <\na\nb\n>", "S:items <\nb\na\n>");
        assertNotNull(changes);
        assertEquals(1, changes.size());
    }

    @Test
    @DisplayName("浮点按 1e-6 相对误差，1.0 与 1.0000001 视为相同")
    void floatTolerance() {
        assertTrue(CfgDiff.valuesEqual("1.0", "1.0000001"));
        assertFalse(CfgDiff.valuesEqual("1.0", "0.5"));
        assertTrue(CfgDiff.valuesEqual("1000000", "1000001"));
        assertFalse(CfgDiff.valuesEqual("1000000", "1000002"));
    }

    @Test
    @DisplayName("布尔只与 0/1 互等，2 不等于 true")
    void booleanOnlyZeroOne() {
        assertTrue(CfgDiff.valuesEqual("true", "1"));
        assertTrue(CfgDiff.valuesEqual("false", "0"));
        assertFalse(CfgDiff.valuesEqual("2", "true"));
        assertFalse(CfgDiff.valuesEqual("2", "1"));
    }

    @Test
    @DisplayName("类型前缀不参与比较（B:true 与 true 等价）")
    void typePrefixIgnored() {
        List<CfgDiff.Change> changes = CfgDiff.diffText("B:allow=true", "allow=true");
        assertNotNull(changes);
        assertEquals(0, changes.size());
    }

    @Test
    @DisplayName("二进制 / 非 UTF-8 不解码")
    void binaryNotDecoded() {
        assertNull(CfgDiff.decodeUtf8(new byte[]{0x61, 0x00, 0x62}));
        // GBK 的「中文」不是合法 UTF-8
        assertNull(CfgDiff.decodeUtf8(new byte[]{(byte) 0xd6, (byte) 0xd0, (byte) 0xce, (byte) 0xc4}));
        assertEquals("ok", CfgDiff.decodeUtf8("ok".getBytes(StandardCharsets.UTF_8)));
        assertEquals("", CfgDiff.decodeUtf8(new byte[0]));
        assertNull(CfgDiff.diffText(new byte[]{0x00}, "a=1".getBytes(StandardCharsets.UTF_8)));
    }

    @Test
    @DisplayName("注释与空行不算条目")
    void commentsIgnored() {
        List<CfgDiff.Entry> entries = CfgDiff.parse(join("# 注释", "// 也是注释", "", "I:x=1"));
        assertNotNull(entries);
        assertEquals(1, entries.size());
        assertEquals("x", entries.get(0).name);
    }

    @Test
    @DisplayName("输出顺序按新文件出现顺序")
    void orderFollowsNewFile() {
        List<CfgDiff.Change> changes = CfgDiff.diffText(join("b=2", "a=1", "c=3"), join("c=30", "a=10", "b=20"));
        assertNotNull(changes);
        assertEquals(Arrays.asList("c", "a", "b"),
            Arrays.asList(changes.get(0).key, changes.get(1).key, changes.get(2).key));
    }

    @Test
    @DisplayName("新增/删除的键不算改写（那是整文件差异）")
    void addedRemovedKeysNotReported() {
        List<CfgDiff.Change> changes = CfgDiff.diffText("a=1", "a=1\nb=2");
        assertNotNull(changes);
        assertEquals(0, changes.size());
    }

    @Test
    @DisplayName("段内同名键用 段.键 展示")
    void duplicateKeyNamesGetSectionPrefix() {
        List<CfgDiff.Change> changes = CfgDiff.diffText(join("[a]", "V=x", "[b]", "V=x"), join("[a]", "V=y", "[b]", "V=x"));
        assertNotNull(changes);
        assertEquals(1, changes.size());
        assertEquals("a.V", changes.get(0).key);
    }
}
