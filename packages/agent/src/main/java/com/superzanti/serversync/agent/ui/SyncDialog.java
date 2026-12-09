package com.superzanti.serversync.agent.ui;

import javax.swing.BorderFactory;
import javax.swing.Box;
import javax.swing.BoxLayout;
import javax.swing.JButton;
import javax.swing.JFrame;
import javax.swing.JLabel;
import javax.swing.JPanel;
import javax.swing.JScrollPane;
import javax.swing.JTextArea;
import javax.swing.SwingUtilities;
import javax.swing.WindowConstants;
import java.awt.BorderLayout;
import java.awt.Component;
import java.awt.Dimension;
import java.awt.Font;
import java.awt.GridLayout;
import java.awt.Toolkit;
import java.awt.event.WindowAdapter;
import java.awt.event.WindowEvent;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 同步失败时给玩家看的窗口：说清楚没同步成、为什么，并给「重试 / 继续启动 / 退出」。
 *
 * <p>只在 Windows 且不是无头环境时由 {@link GuiSupport} 放行。窗口里的内容全部来自
 * {@link SyncDialogModel}，这里只负责画出来和等人点按钮。</p>
 */
public final class SyncDialog {

    private SyncDialog() {
    }

    /** 点「重试」时重新跑一次完整同步，返回新的结果模型。 */
    @FunctionalInterface
    public interface RetryAction {
        SyncDialogModel run();
    }

    /**
     * 弹窗并等待用户选择。
     *
     * @return 最终退出码：继续启动 → 0；退出 → 原退出码（重试成功后再退出也是 0）
     */
    public static int show(SyncDialogModel first, RetryAction retry) {
        CountDownLatch done = new CountDownLatch(1);
        int[] result = {first.exitCode()};
        SwingUtilities.invokeLater(() -> {
            Dialog dialog = new Dialog(first, retry, done, result);
            dialog.open();
        });
        try {
            done.await();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return first.exitCode();
        }
        return result[0];
    }

    /** 一次弹窗会话；重试期间原地刷新，不叠新窗口。 */
    private static final class Dialog extends JFrame {

        private final RetryAction retry;
        private final CountDownLatch done;
        private final int[] result;
        private final AtomicBoolean finished = new AtomicBoolean(false);

        private final JLabel titleLabel = new JLabel();
        private final JLabel reasonLabel = new JLabel();
        private final JLabel hintLabel = new JLabel();
        private final JButton detailsToggle = new JButton();
        private final JTextArea detailsArea = new JTextArea();
        private final JScrollPane detailsScroll = new JScrollPane(detailsArea);
        private final JButton retryButton = new JButton("重试");
        private final JButton continueButton = new JButton("继续启动");
        private final JButton quitButton = new JButton("退出");

        private SyncDialogModel model;
        private boolean detailsExpanded;

        Dialog(SyncDialogModel first, RetryAction retry, CountDownLatch done, int[] result) {
            super();
            this.model = first;
            this.retry = retry;
            this.done = done;
            this.result = result;
            setDefaultCloseOperation(WindowConstants.DO_NOTHING_ON_CLOSE);
            setMinimumSize(new Dimension(480, 320));
            setPreferredSize(new Dimension(480, 320));
            build();
            addWindowListener(new WindowAdapter() {
                @Override
                public void windowClosing(WindowEvent e) {
                    choose(SyncDialogModel.Choice.QUIT);
                }
            });
            render();
        }

        private void build() {
            JPanel root = new JPanel(new BorderLayout(12, 12));
            root.setBorder(BorderFactory.createEmptyBorder(16, 20, 14, 20));

            JPanel head = new JPanel();
            head.setLayout(new BoxLayout(head, BoxLayout.Y_AXIS));
            titleLabel.setFont(titleLabel.getFont().deriveFont(Font.BOLD, 18f));
            titleLabel.setAlignmentX(Component.LEFT_ALIGNMENT);
            reasonLabel.setAlignmentX(Component.LEFT_ALIGNMENT);
            hintLabel.setAlignmentX(Component.LEFT_ALIGNMENT);
            hintLabel.setForeground(java.awt.Color.DARK_GRAY);
            head.add(titleLabel);
            head.add(Box.createVerticalStrut(10));
            head.add(reasonLabel);
            head.add(Box.createVerticalStrut(6));
            head.add(hintLabel);
            head.add(Box.createVerticalStrut(12));

            detailsToggle.setAlignmentX(Component.LEFT_ALIGNMENT);
            detailsToggle.addActionListener(e -> {
                detailsExpanded = !detailsExpanded;
                // 只改 detailsExpanded 不重设文字的话，展开后箭头仍是 ▸（WO-14）。
                detailsToggle.setText(SyncDialogModel.toggleLabel(detailsExpanded, model.detailsLabel()));
                renderDetails();
                pack();
            });
            head.add(detailsToggle);

            detailsArea.setEditable(false);
            detailsArea.setLineWrap(false);
            detailsArea.setFont(new Font(Font.MONOSPACED, Font.PLAIN, 12));
            detailsScroll.setVisible(false);
            detailsScroll.setAlignmentX(Component.LEFT_ALIGNMENT);
            head.add(Box.createVerticalStrut(6));
            head.add(detailsScroll);

            JPanel buttons = new JPanel(new GridLayout(1, 3, 10, 0));
            retryButton.addActionListener(e -> startRetry());
            continueButton.addActionListener(e -> choose(SyncDialogModel.Choice.CONTINUE));
            quitButton.addActionListener(e -> choose(SyncDialogModel.Choice.QUIT));
            buttons.add(retryButton);
            buttons.add(continueButton);
            buttons.add(quitButton);

            JPanel south = new JPanel(new java.awt.FlowLayout(java.awt.FlowLayout.RIGHT, 0, 0));
            south.add(buttons);

            root.add(head, BorderLayout.CENTER);
            root.add(south, BorderLayout.SOUTH);
            setContentPane(root);

            retryButton.setEnabled(model.retryEnabled());
            continueButton.setEnabled(model.continueEnabled());
        }

        void open() {
            pack();
            setLocationRelativeTo(null);
            setVisible(true);
            toFront();
            requestFocus();
            Toolkit.getDefaultToolkit().beep();
        }

        private void render() {
            if (model.exitCode() == com.superzanti.serversync.agent.SyncResult.OK) {
                titleLabel.setText(SyncDialogModel.successTitle());
                reasonLabel.setText("同步已完成，可以启动游戏。");
                hintLabel.setText("");
                detailsToggle.setVisible(false);
                detailsScroll.setVisible(false);
                retryButton.setVisible(false);
                continueButton.setEnabled(true);
                continueButton.setText("启动游戏");
                quitButton.setText("退出");
                return;
            }
            titleLabel.setText(model.title());
            reasonLabel.setText(model.reason());
            hintLabel.setText(model.hint());
            detailsToggle.setVisible(true);
            detailsToggle.setText(SyncDialogModel.toggleLabel(detailsExpanded, model.detailsLabel()));
            continueButton.setText("继续启动");
            retryButton.setVisible(true);
            continueButton.setEnabled(model.continueEnabled());
            renderDetails();
        }

        private void renderDetails() {
            if (!detailsExpanded || model.exitCode() == com.superzanti.serversync.agent.SyncResult.OK) {
                detailsScroll.setVisible(false);
                return;
            }
            List<String> visible = model.visibleDetails();
            StringBuilder text = new StringBuilder();
            for (String line : visible) {
                text.append(line).append('\n');
            }
            int hidden = model.hiddenCount();
            if (hidden > 0) {
                text.append("还有 ").append(hidden).append(" 项\n");
            }
            detailsArea.setText(text.toString());
            detailsArea.setCaretPosition(0);
            detailsScroll.setVisible(true);
            detailsScroll.setPreferredSize(new Dimension(420, 120));
        }

        private void startRetry() {
            retryButton.setEnabled(false);
            continueButton.setEnabled(false);
            quitButton.setEnabled(false);
            hintLabel.setText("正在重试…");
            Thread worker = new Thread(() -> {
                SyncDialogModel next;
                try {
                    next = retry.run();
                } catch (Throwable t) {
                    next = model;
                }
                SyncDialogModel finalNext = next;
                SwingUtilities.invokeLater(() -> {
                    model = finalNext;
                    detailsExpanded = false;
                    retryButton.setEnabled(true);
                    quitButton.setEnabled(true);
                    render();
                    pack();
                });
            }, "gtnh-sync-retry");
            worker.setDaemon(true);
            worker.start();
        }

        private void choose(SyncDialogModel.Choice choice) {
            if (!finished.compareAndSet(false, true)) {
                return;
            }
            if (choice == SyncDialogModel.Choice.RETRY) {
                return;
            }
            result[0] = model.exitCodeFor(choice);
            setVisible(false);
            dispose();
            done.countDown();
        }
    }
}
