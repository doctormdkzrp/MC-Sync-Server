package com.superzanti.serversync.agent.cli;

import com.superzanti.serversync.agent.SyncResult;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * {@code doctor} 的离线部分：配置读不到、字段缺失、退出码映射。
 *
 * <p>联网那几条（manifest / agent 版本）在单测里不该依赖真实服务端，
 * 所以这里只覆盖「不联网就能判定」的分支。</p>
 */
public class DoctorTest {

    @Test
    @DisplayName("A missing config file is reported as a configuration error")
    void missingConfig(@TempDir Path dir) {
        Doctor.Report report = Doctor.run(dir.resolve("nope.json"), null);
        assertFalse(report.configLoaded);
        assertFalse(report.allOk());
        assertEquals(SyncResult.CONFIG_ERROR, report.exitCode());
        assertEquals(1, report.checks.size());
        assertTrue(report.checks.get(0).detail.contains("不存在"), report.checks.get(0).detail);
    }

    @Test
    @DisplayName("An unparseable config is reported instead of throwing")
    void brokenConfig(@TempDir Path dir) throws Exception {
        Path file = dir.resolve("agent-config.json");
        Files.write(file, "{not json".getBytes(StandardCharsets.UTF_8));
        Doctor.Report report = Doctor.run(file, null);
        assertFalse(report.configLoaded);
        assertEquals(SyncResult.CONFIG_ERROR, report.exitCode());
    }

    @Test
    @DisplayName("A config with no serverUrl fails the serverUrl check and is not all ok")
    void noServerUrl(@TempDir Path dir) throws Exception {
        Path file = dir.resolve("agent-config.json");
        Files.write(file, ("{\"instancePath\":\"" + dir.toString().replace("\\", "\\\\") + "\"}")
            .getBytes(StandardCharsets.UTF_8));

        Doctor.Report report = Doctor.run(file, null);
        assertTrue(report.configLoaded);
        assertFalse(report.allOk());
        // serverUrl 无效就不该去连服务端，直接按「不可达」收口。
        assertEquals(SyncResult.SERVER_UNREACHABLE, report.exitCode());
        boolean serverUrlChecked = report.checks.stream()
            .anyMatch(check -> check.name.equals("serverUrl") && !check.ok);
        assertTrue(serverUrlChecked, "serverUrl 缺失必须报出来");
    }

    @Test
    @DisplayName("A non http(s) serverUrl is rejected before any network call")
    void badSchemeIsRejected(@TempDir Path dir) throws Exception {
        Path file = dir.resolve("agent-config.json");
        Files.write(file, "{\"serverUrl\":\"ftp://host/x\"}".getBytes(StandardCharsets.UTF_8));
        Doctor.Report report = Doctor.run(file, null);
        assertTrue(report.configLoaded);
        assertFalse(report.serverReached);
        assertEquals(SyncResult.SERVER_UNREACHABLE, report.exitCode());
    }

    @Test
    @DisplayName("The submit token is described by length only, never echoed")
    void tokenIsNotEchoed(@TempDir Path dir) throws Exception {
        Path file = dir.resolve("agent-config.json");
        Files.write(file, "{\"serverUrl\":\"http://127.0.0.1:1\",\"submitToken\":\"super-secret\"}"
            .getBytes(StandardCharsets.UTF_8));
        Doctor.Report report = Doctor.run(file, null);
        Doctor.Check token = report.checks.stream()
            .filter(check -> check.name.equals("submitToken"))
            .findFirst().orElseThrow();
        assertTrue(token.ok);
        assertFalse(token.detail.contains("super-secret"), "令牌内容不该出现在输出里：" + token.detail);
    }

    @Test
    @DisplayName("readStringField reads only string values and survives junk")
    void readStringField() {
        assertEquals("abc", Doctor.readStringField("{\"version\":\"abc\"}", "version"));
        assertNull(Doctor.readStringField("{\"version\":42}", "version"));
        assertNull(Doctor.readStringField("{\"other\":\"abc\"}", "version"));
        assertNull(Doctor.readStringField("not json", "version"));
        assertNull(Doctor.readStringField(null, "version"));
    }
}
