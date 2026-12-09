package com.superzanti.serversync.agent.ui;

import java.awt.GraphicsEnvironment;
import java.io.PrintStream;
import java.util.Locale;

/**
 * 判断这台机器上能不能弹窗。
 *
 * <p>三条都要满足：没有开 {@code --no-gui}、不是无头环境、是 Windows。
 * 启动器（Prism）里跑的是 Windows，直接双击我们的 jar 也应该能弹；
 * CI、SSH、WSL 里没有桌面，硬弹只会卡住。</p>
 */
public final class GuiSupport {

    /**
     * 关掉弹窗的系统属性：自动化测试、无人值守脚本用。
     *
     * <p>与 {@code --no-gui} 的区别只在于作用范围：这个属性对同 JVM 的所有调用生效。</p>
     */
    public static final String NO_GUI_PROPERTY = "gtnh.sync.no-gui";

    private GuiSupport() {
    }

    /** 能不能弹窗。 */
    public static boolean canShowDialog(boolean noGui) {
        if (noGui || Boolean.getBoolean(NO_GUI_PROPERTY)) {
            return false;
        }
        return !isHeadless() && isWindows();
    }

    /** 无头：显式设了 {@code java.awt.headless=true}，或者 AWT 自己说没显示器。 */
    public static boolean isHeadless() {
        if (Boolean.getBoolean("java.awt.headless")) {
            return true;
        }
        try {
            return GraphicsEnvironment.isHeadless();
        } catch (Throwable ignored) {
            // 极早期或受限环境里 AWT 可能初始化失败，按无头处理更安全
            return true;
        }
    }

    public static boolean isWindows() {
        String os = System.getProperty("os.name", "");
        return os.toLowerCase(Locale.ROOT).startsWith("windows");
    }

    /**
     * 不能弹窗时把窗口内容原样写到 stderr：标题、原因、详情逐行。
     *
     * <p>此时没有「继续启动」，等同于「退出」，退出码由调用方保持原值。</p>
     */
    public static void printFallback(PrintStream err, SyncDialogModel model) {
        err.println("[gtnh-sync-agent] " + model.title());
        err.println("[gtnh-sync-agent]   " + model.reason());
        String hint = model.hint();
        if (hint != null && !hint.isEmpty()) {
            err.println("[gtnh-sync-agent]   " + hint);
        }
        for (String detail : model.details()) {
            err.println("[gtnh-sync-agent]   - " + detail);
        }
        int hidden = model.hiddenCount();
        if (hidden > 0) {
            err.println("[gtnh-sync-agent]   ……还有 " + hidden + " 项");
        }
    }
}
