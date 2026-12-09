package com.superzanti.serversync.agent.ui;

import com.superzanti.serversync.agent.AgentConfig;
import com.superzanti.serversync.agent.SyncReport;
import com.superzanti.serversync.agent.SyncResult;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** 弹窗内容的数据模型（WO-11）：标题、原因、详情、按钮可用性、返回值映射。 */
public class SyncDialogModelTest {

    private String originalHeadless;

    @BeforeEach
    void rememberHeadless() {
        originalHeadless = System.getProperty("java.awt.headless");
    }

    @AfterEach
    void restoreHeadless() {
        if (originalHeadless == null) {
            System.clearProperty("java.awt.headless");
        } else {
            System.setProperty("java.awt.headless", originalHeadless);
        }
    }

    private static AgentConfig config(String serverUrl, int connectTimeoutSeconds) {
        AgentConfig config = new AgentConfig();
        config.serverUrl = serverUrl;
        config.connectTimeoutSeconds = connectTimeoutSeconds;
        return config;
    }

    @Test
    @DisplayName("标题按退出码取")
    void titles() {
        assertEquals("同步未完成", SyncDialogModel.titleFor(SyncResult.EXIT_MODS_DELETE_FAILED));
        assertEquals("同步未完成", SyncDialogModel.titleFor(SyncResult.EXIT_CONNECT_FAILED));
        assertEquals("同步失败", SyncDialogModel.titleFor(SyncResult.EXIT_TRANSFER_FAILED));
        assertEquals("服务端版本落后", SyncDialogModel.titleFor(SyncResult.EXIT_SERVER_STALE));
        assertEquals("同步配置错误", SyncDialogModel.titleFor(SyncResult.CONFIG_ERROR));
        assertEquals("同步未完成", SyncDialogModel.titleFor(SyncResult.FAILURES));
        assertEquals("同步完成", SyncDialogModel.successTitle());
    }

    @Test
    @DisplayName("连不上：原因带地址与超时秒数，详情只有一行")
    void connectFailure() {
        SyncReport report = new SyncReport();
        report.addFailure(SyncReport.FAIL_CONNECT, "", "未获取清单（无法连接服务端）：cannot reach server");
        SyncDialogModel model = SyncDialogModel.of(
            SyncResult.EXIT_CONNECT_FAILED, SyncResult.of(SyncResult.EXIT_CONNECT_FAILED, "cannot reach server"),
            report, config("http://10.9.0.3:38081", 3));

        assertEquals("同步未完成", model.title());
        assertTrue(model.reason().contains("10.9.0.3:38081"), model.reason());
        assertTrue(model.reason().contains("3 秒"), model.reason());
        assertEquals(List.of("未获取清单（无法连接 10.9.0.3:38081，超时 3 秒）"), model.details());
        assertTrue(model.continueEnabled(), "连不上可以「继续启动」，玩家自己决定");
    }

    @Test
    @DisplayName("下载 / 校验 / 删除失败各自成一行详情")
    void transferAndDeleteDetails() {
        SyncReport report = new SyncReport();
        report.addFailure(SyncReport.FAIL_DOWNLOAD, "mods/okbackpack-26.12.05.0.jar", "mods/okbackpack-26.12.05.0.jar 下载失败：连接超时");
        report.addFailure(SyncReport.FAIL_HASH, "mods/gtit-v2.1.41.jar", "mods/gtit-v2.1.41.jar 校验不符：期望 ce9c188a，实际 0a3f");
        SyncDialogModel model = SyncDialogModel.of(SyncResult.EXIT_TRANSFER_FAILED, null, report, config("http://x", 3));

        assertEquals("同步失败", model.title());
        assertTrue(model.reason().contains("下载失败"), model.reason());
        assertEquals(2, model.details().size());
        assertTrue(model.details().get(1).contains("校验不符"));
        assertEquals("详情（2 项未同步）", model.detailsLabel());
        assertTrue(model.continueEnabled());
    }

    @Test
    @DisplayName("退出码 3：继续启动置灰，详情说清哪个文件删不掉")
    void deleteFailureDisablesContinue() {
        SyncReport report = new SyncReport();
        report.addFailure(SyncReport.FAIL_DELETE, "mods/gtit-v1.8.59.jar", "mods/gtit-v1.8.59.jar 无法删除：文件被占用");
        SyncDialogModel model = SyncDialogModel.of(SyncResult.EXIT_MODS_DELETE_FAILED, null, report,
            config("http://127.0.0.1:38081", 3));

        assertEquals("同步未完成", model.title());
        assertFalse(model.continueEnabled(), "删不掉的 mod 带进游戏会崩，不许继续");
        assertTrue(model.details().get(0).contains("无法删除"));
        assertEquals(SyncResult.EXIT_MODS_DELETE_FAILED, model.exitCodeFor(SyncDialogModel.Choice.QUIT));
        assertEquals(SyncResult.OK, model.exitCodeFor(SyncDialogModel.Choice.CONTINUE));
    }

    @Test
    @DisplayName("退出码 6：标题「服务端版本落后」且继续启动置灰")
    void staleDisablesContinue() {
        SyncReport report = new SyncReport();
        report.addFailure(SyncReport.FAIL_VERSION, "", "服务端版本 139 低于本机已同步版本 141");
        SyncDialogModel model = SyncDialogModel.of(SyncResult.EXIT_SERVER_STALE, null, report,
            config("http://10.9.0.3:38081", 3));

        assertEquals("服务端版本落后", model.title());
        assertFalse(model.continueEnabled());
        assertTrue(model.reason().contains("139"), model.reason());
        assertTrue(model.details().get(0).contains("141"));
    }

    @Test
    @DisplayName("详情最多显示 20 行，其余折叠成计数")
    void detailsAreCapped() {
        SyncReport report = new SyncReport();
        for (int i = 0; i < 23; i++) {
            report.addFailure(SyncReport.FAIL_DOWNLOAD, "mods/m" + i + ".jar", "mods/m" + i + ".jar 下载失败：连接超时");
        }
        SyncDialogModel model = SyncDialogModel.of(SyncResult.EXIT_TRANSFER_FAILED, null, report, config("http://x", 3));

        assertEquals(23, model.details().size());
        assertEquals(20, model.visibleDetails().size());
        assertEquals(3, model.hiddenCount());
        assertEquals("详情（23 项未同步）", model.detailsLabel());
    }

    @Test
    @DisplayName("没有失败明细时用结果消息兜底")
    void fallbackToResultMessage() {
        SyncDialogModel model = SyncDialogModel.of(SyncResult.CONFIG_ERROR,
            SyncResult.of(SyncResult.CONFIG_ERROR, "实例目录不存在"), null, config("http://x", 3));

        assertEquals("同步配置错误", model.title());
        assertEquals("实例目录不存在。", model.reason());
        assertEquals(List.of("实例目录不存在"), model.details());
        assertEquals("详情（1 项未同步）", model.detailsLabel());
    }

    @Test
    @DisplayName("serverUrl 解析：缺端口补 80/443，非法值退回原文")
    void addressParsing() {
        assertEquals("10.9.0.3:38081", SyncDialogModel.address(config("http://10.9.0.3:38081", 3)));
        assertEquals("example.com:80", SyncDialogModel.address(config("http://example.com", 3)));
        assertEquals("example.com:443", SyncDialogModel.address(config("https://example.com", 3)));
        assertEquals("未知服务端", SyncDialogModel.address(config("", 3)));
        assertEquals("未知服务端", SyncDialogModel.address(null));
    }

    @Test
    @DisplayName("折叠按钮文字随展开状态切换箭头（WO-14）")
    void toggleLabelSwitchesArrow() {
        assertEquals("▸ 详情（3 项未同步）", SyncDialogModel.toggleLabel(false, "详情（3 项未同步）"));
        assertEquals("▾ 详情（3 项未同步）", SyncDialogModel.toggleLabel(true, "详情（3 项未同步）"));
        assertEquals("▾ 详情", SyncDialogModel.toggleLabel(true, "详情"));
    }

    @Test
    @DisplayName("无界面降级：标题、原因、详情逐行写 stderr")
    void fallbackPrintsEverything() {
        SyncReport report = new SyncReport();
        report.addFailure(SyncReport.FAIL_DOWNLOAD, "mods/a.jar", "mods/a.jar 下载失败：连接超时");
        SyncDialogModel model = SyncDialogModel.of(SyncResult.EXIT_TRANSFER_FAILED, null, report,
            config("http://10.9.0.3:38081", 3));

        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        GuiSupport.printFallback(new PrintStream(buffer, true, StandardCharsets.UTF_8), model);
        String text = buffer.toString(StandardCharsets.UTF_8);

        assertTrue(text.contains("同步失败"), text);
        assertTrue(text.contains("mods/a.jar 下载失败：连接超时"), text);
        assertTrue(text.contains("本次启动不会同步 mod 与配置"), text);
    }
}
