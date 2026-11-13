package com.mcsync.bootstrap;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

/**
 * 壳自己解析配置的那点逻辑（不引 JSON 库，靠正则 + 手工反转义）。
 *
 * <p>这里最要紧的是 {@link BootstrapAgent#unescapeJson}：它以前是连着两次
 * {@code String.replace}，顺序错了会把 {@code \\\"} 这类序列改成错误结果，
 * 而它的唯一用途是取 Windows 路径，错了就是「服务器地址少一截」这种难查的怪事。</p>
 */
public class BootstrapAgentTest {

    @Test
    @DisplayName("Windows paths keep their backslashes after unescaping")
    void windowsPathSurvivesUnescape() {
        assertEquals("D:\\instances\\GTNH", BootstrapAgent.unescapeJson("D:\\\\instances\\\\GTNH"));
    }

    @Test
    @DisplayName("Escaped quotes and control escapes are decoded in one pass")
    void decodesCommonEscapes() {
        assertEquals("a\"b", BootstrapAgent.unescapeJson("a\\\"b"));
        assertEquals("line\nbreak", BootstrapAgent.unescapeJson("line\\nbreak"));
        assertEquals("tab\there", BootstrapAgent.unescapeJson("tab\\there"));
        assertEquals("back\\slash", BootstrapAgent.unescapeJson("back\\\\slash"));
        assertEquals("slash/to", BootstrapAgent.unescapeJson("slash\\/to"));
    }

    @Test
    @DisplayName("A unicode escape sequence becomes the real character")
    void decodesUnicodeEscape() {
        assertEquals("\u4e2d", BootstrapAgent.unescapeJson("\\u4e2d"));
        // 大写十六进制也要认。
        assertEquals("\u4E2D", BootstrapAgent.unescapeJson("\\u4E2D"));
    }

    @Test
    @DisplayName("An unknown escape is kept verbatim instead of swallowing the character")
    void unknownEscapeIsPreserved() {
        // 只吞掉用户路径里的字符比留着反斜杠更糟：宁可原样保留。
        assertEquals("\\q", BootstrapAgent.unescapeJson("\\q"));
        assertEquals("trailing\\", BootstrapAgent.unescapeJson("trailing\\"));
    }

    @Test
    @DisplayName("jsonField reads a plain config and tolerates whitespace")
    void readsJsonField() {
        String json = "{\n  \"serverUrl\" : \"http://127.0.0.1:38080\",\n  \"submitToken\": \"t\"\n}";
        assertEquals("http://127.0.0.1:38080", BootstrapAgent.jsonField(json, "serverUrl"));
        assertEquals("t", BootstrapAgent.jsonField(json, "submitToken"));
        assertNull(BootstrapAgent.jsonField(json, "missing"));
        assertNull(BootstrapAgent.jsonField(null, "serverUrl"));
        assertNull(BootstrapAgent.jsonField(json, ""));
    }

    @Test
    @DisplayName("A field value holding an escaped quote does not truncate early")
    void valueWithEscapedQuote() {
        String json = "{\"serverUrl\":\"http://host/a\\\"b\",\"x\":1}";
        assertEquals("http://host/a\"b", BootstrapAgent.jsonField(json, "serverUrl"));
    }
}
