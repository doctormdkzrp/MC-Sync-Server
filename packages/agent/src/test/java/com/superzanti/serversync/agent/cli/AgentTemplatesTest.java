package com.superzanti.serversync.agent.cli;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** init 模板生成：字段齐全、加载器影响默认清单、不覆盖玩家手改的文件。 */
public class AgentTemplatesTest {

    @Test
    @DisplayName("The generated template carries every field the contract lists")
    void templateHasContractFields() {
        AgentTemplates.InitOptions options = new AgentTemplates.InitOptions();
        options.serverUrl = "http://h:1";
        options.instancePath = "D:\\inst";
        String json = AgentTemplates.toJson(options);

        for (String field : new String[]{
            "serverUrl", "instancePath", "submitToken", "profile", "pack", "maxSeconds",
            "downloadThreads", "stateFile", "logFile", "ignoreGlobs", "keepGlobs"}) {
            assertTrue(json.contains("\"" + field + "\""), "模板缺字段：" + field);
        }
        assertTrue(json.contains("\"$schema\": \"gtnh-sync-agent/" + com.superzanti.serversync.agent.AgentVersion.VERSION + "\""));
        assertTrue(json.contains("\"stateFile\": \"state.json\""), "stateFile 必须按实例目录解析");
    }

    @Test
    @DisplayName("--loader fabric changes the default ignore globs")
    void loaderChangesGlobs() {
        AgentTemplates.InitOptions fabric = new AgentTemplates.InitOptions();
        fabric.loader = Loader.FABRIC;
        assertTrue(AgentTemplates.toJson(fabric).contains(".fabric/**"));

        AgentTemplates.InitOptions vanilla = new AgentTemplates.InitOptions();
        vanilla.loader = Loader.VANILLA;
        assertFalse(AgentTemplates.toJson(vanilla).contains("**/*.disabled"));
    }

    @Test
    @DisplayName("Windows backslashes in paths are escaped so the JSON still parses")
    void escapesBackslashes() {
        assertEquals("D:\\\\inst\\\"x", AgentTemplates.escape("D:\\inst\"x"));
        assertEquals("\\n", AgentTemplates.escape("\n"));
        assertEquals("", AgentTemplates.escape(null));
    }

    @Test
    @DisplayName("write refuses to clobber an existing config unless forced")
    void writeRespectsExistingFile(@TempDir Path dir) throws Exception {
        Path target = dir.resolve("agent-config.json");
        assertTrue(AgentTemplates.write(target, AgentTemplates.toJson(new AgentTemplates.InitOptions()), false));
        String original = new String(Files.readAllBytes(target), java.nio.charset.StandardCharsets.UTF_8);
        assertFalse(AgentTemplates.write(target, "{\"serverUrl\":\"x\"}", false));
        assertEquals(original,
            new String(Files.readAllBytes(target), java.nio.charset.StandardCharsets.UTF_8));
        assertTrue(AgentTemplates.write(target, "{\"serverUrl\":\"http://h:1\"}", true));
    }

    @Test
    @DisplayName("A null target is a programming error, not a silent success")
    void writeNeedsTarget() {
        assertThrows(IllegalArgumentException.class, () -> AgentTemplates.write(null, "{}", false));
    }

    @Test
    @DisplayName("verify rejects a config without serverUrl")
    void verifyRequiresServerUrl(@TempDir Path dir) throws Exception {
        Path empty = dir.resolve("a.json");
        Files.write(empty, "{\"instancePath\":\"D:\\\\x\"}".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertFalse(AgentTemplates.verify(empty));

        Path good = dir.resolve("b.json");
        Files.write(good, "{\"serverUrl\":\"http://h:1\"}".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertTrue(AgentTemplates.verify(good));
    }
}
