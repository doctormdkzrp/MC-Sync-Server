package com.superzanti.serversync.agent.ui;

import com.superzanti.serversync.agent.AgentConfig;
import com.superzanti.serversync.agent.SyncReport;
import com.superzanti.serversync.agent.SyncResult;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * 同步失败弹窗要显示的内容。
 *
 * <p>把「退出码 + 报告」翻译成标题、一句原因、若干详情行和按钮可用性。
 * 纯数据，不碰 Swing，便于单测。</p>
 */
public final class SyncDialogModel {

    /** 主窗口能显示多少行详情，超出折叠成「还有 N 项」。 */
    public static final int MAX_VISIBLE_DETAILS = 20;

    /** 用户在弹窗上按下哪个键。 */
    public enum Choice { RETRY, CONTINUE, QUIT }

    private final int exitCode;
    private final String title;
    private final String reason;
    private final String hint;
    private final List<String> details;

    private SyncDialogModel(int exitCode, String title, String reason, String hint, List<String> details) {
        this.exitCode = exitCode;
        this.title = title;
        this.reason = reason;
        this.hint = hint;
        this.details = Collections.unmodifiableList(new ArrayList<>(details));
    }

    /**
     * 由一次同步的结果构造。
     *
     * @param exitCode 本次返回的退出码（非 0）
     * @param result   同步结果，可为 null（例如启动阶段直接失败）
     * @param report   结构化报告，可为 null
     * @param config   配置，用来从 serverUrl 拼「地址 + 超时」；可为 null
     */
    public static SyncDialogModel of(int exitCode, SyncResult result, SyncReport report, AgentConfig config) {
        List<String> details = new ArrayList<>();
        String reason = null;
        if (report != null) {
            for (SyncReport.Failure failure : report.failures()) {
                String line = failureLine(failure, config);
                if (line != null && !details.contains(line)) {
                    details.add(line);
                }
            }
            reason = firstReason(report, config);
        }
        if (reason == null || reason.isEmpty()) {
            reason = fallbackReason(exitCode, result, config);
        }
        if (details.isEmpty() && result != null && result.message != null && !result.message.isEmpty()) {
            details.add(result.message);
        }
        return new SyncDialogModel(exitCode, titleFor(exitCode), reason, hintFor(exitCode), details);
    }

    /** 退出码对应的窗口标题。 */
    public static String titleFor(int exitCode) {
        switch (exitCode) {
            case SyncResult.EXIT_MODS_DELETE_FAILED:
                return "同步未完成";
            case SyncResult.EXIT_CONNECT_FAILED:
                return "同步未完成";
            case SyncResult.EXIT_TRANSFER_FAILED:
                return "同步失败";
            case SyncResult.EXIT_SERVER_STALE:
                return "服务端版本落后";
            case SyncResult.CONFIG_ERROR:
                return "同步配置错误";
            default:
                return "同步未完成";
        }
    }

    /** 成功或没有失败项时，弹窗其实不该出现；这条文案只给「重试后成功」用。 */
    public static String successTitle() {
        return "同步完成";
    }

    private static String hintFor(int exitCode) {
        if (exitCode == SyncResult.CONFIG_ERROR) {
            return "请检查配置文件里的 serverUrl 与 instancePath。";
        }
        if (exitCode == SyncResult.EXIT_SERVER_STALE) {
            return "服务端被回滚过，本次启动不会同步，以免把本机文件降级。";
        }
        return "本次启动不会同步 mod 与配置。";
    }

    /** 失败项 → 一行详情。 */
    private static String failureLine(SyncReport.Failure failure, AgentConfig config) {
        String detail = failure.detail == null ? "" : failure.detail.trim();
        if (SyncReport.FAIL_CONNECT.equals(failure.kind)) {
            return "未获取清单（无法连接 " + address(config) + "，超时 " + timeoutSeconds(config) + " 秒）";
        }
        return detail.isEmpty() ? null : detail;
    }

    private static String firstReason(SyncReport report, AgentConfig config) {
        for (SyncReport.Failure failure : report.failures()) {
            if (SyncReport.FAIL_CONNECT.equals(failure.kind)) {
                return "无法连接同步服务（" + address(config) + "，超时 " + timeoutSeconds(config) + " 秒）。";
            }
            if (failure.detail != null && !failure.detail.trim().isEmpty()) {
                String text = failure.detail.trim();
                return text.endsWith("。") || text.endsWith("！") ? text : text + "。";
            }
        }
        return null;
    }

    private static String fallbackReason(int exitCode, SyncResult result, AgentConfig config) {
        if (exitCode == SyncResult.EXIT_CONNECT_FAILED) {
            return "无法连接同步服务（" + address(config) + "，超时 " + timeoutSeconds(config) + " 秒）。";
        }
        if (result != null && result.message != null && !result.message.isEmpty()) {
            String message = result.message.trim();
            return message.endsWith("。") || message.endsWith("！") ? message : message + "。";
        }
        return "同步没有完成，原因未知。";
    }

    /** 从 serverUrl 取「主机:端口」；取不到就写「未知服务端」。 */
    static String address(AgentConfig config) {
        if (config == null || config.serverUrl == null || config.serverUrl.trim().isEmpty()) {
            return "未知服务端";
        }
        String text = config.serverUrl.trim();
        try {
            URI uri = new URI(text);
            String host = uri.getHost();
            if (host != null && !host.isEmpty()) {
                int port = uri.getPort();
                if (port <= 0) {
                    port = "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
                }
                return host + ":" + port;
            }
        } catch (URISyntaxException ignored) {
            // 不是合法 URI，退回原文
        }
        String stripped = text.replaceFirst("^[A-Za-z]+://", "");
        int slash = stripped.indexOf('/');
        return slash >= 0 ? stripped.substring(0, slash) : stripped;
    }

    private static int timeoutSeconds(AgentConfig config) {
        return config == null ? 0 : Math.max(0, config.connectTimeoutSeconds);
    }

    public int exitCode() {
        return exitCode;
    }

    public String title() {
        return title;
    }

    public String reason() {
        return reason;
    }

    public String hint() {
        return hint;
    }

    /** 全部详情行（可能超过界面上直接显示的行数）。 */
    public List<String> details() {
        return details;
    }

    /** 「详情（3 项未同步）」这样的折叠按钮文案。 */
    public String detailsLabel() {
        if (details.isEmpty()) {
            return "详情";
        }
        return "详情（" + details.size() + " 项未同步）";
    }

    /**
     * 折叠按钮的完整文字：展开时 `▾`，收起时 `▸`（WO-14）。
     *
     * <p>抽成静态方法是为了让箭头能单独断言——Swing 监听里的文字更新不好在无头环境里验。</p>
     */
    public static String toggleLabel(boolean expanded, String detailsLabel) {
        return (expanded ? "▾ " : "▸ ") + detailsLabel;
    }

    /** 界面上直接显示的前 {@link #MAX_VISIBLE_DETAILS} 行。 */
    public List<String> visibleDetails() {
        if (details.size() <= MAX_VISIBLE_DETAILS) {
            return details;
        }
        return details.subList(0, MAX_VISIBLE_DETAILS);
    }

    /** 被折叠掉的条数（0 表示全显示）。 */
    public int hiddenCount() {
        return Math.max(0, details.size() - MAX_VISIBLE_DETAILS);
    }

    /** 退出码 3、6 时不允许「继续启动」：带着旧 mod 或降级版本进游戏会出问题。 */
    public boolean continueEnabled() {
        return exitCode != SyncResult.EXIT_MODS_DELETE_FAILED && exitCode != SyncResult.EXIT_SERVER_STALE;
    }

    public boolean retryEnabled() {
        return true;
    }

    /** 按下按钮后应返回的退出码。 */
    public int exitCodeFor(Choice choice) {
        if (choice == Choice.CONTINUE) {
            return SyncResult.OK;
        }
        if (choice == Choice.QUIT) {
            return exitCode;
        }
        // 重试由调用方重新执行同步，这里先保持原退出码
        return exitCode;
    }

    @Override
    public String toString() {
        return String.format(Locale.ROOT, "SyncDialogModel{exitCode=%d, title=%s, details=%d}",
            exitCode, title, details.size());
    }
}
