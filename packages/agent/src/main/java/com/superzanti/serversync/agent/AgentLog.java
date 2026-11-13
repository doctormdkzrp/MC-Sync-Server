package com.superzanti.serversync.agent;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.time.Instant;
import java.io.BufferedWriter;

/**
 * Append-only UTF-8 log writer. Every line is: <ISO8601> <LEVEL> <message>.
 * Never throws; logging failures are swallowed so the agent can always proceed.
 *
 * <p>单个日志超过 {@link #MAX_BYTES} 就轮转：{@code agent.log} → {@code agent.log.1}，
 * 老的依次后移，保留 {@link #MAX_BACKUPS} 份。没有轮转时，一个长期游玩的玩家
 * 这个文件会无限长（每次启动都写几百行），最后既打不开也吞磁盘。</p>
 */
public class AgentLog {
    /** 单文件上限 5 MB。 */
    static final long MAX_BYTES = 5L * 1024L * 1024L;
    /** 保留的历史份数。 */
    static final int MAX_BACKUPS = 3;

    private final Object lock = new Object();
    private final Path file;
    private BufferedWriter writer;

    public AgentLog(Path file) {
        this.file = file == null ? null : file.toAbsolutePath();
        open(this.file);
    }

    private void open(Path target) {
        if (target == null) {
            return;
        }
        try {
            Path parent = target.getParent();
            if (parent != null) {
                Files.createDirectories(parent);
            }
            writer = Files.newBufferedWriter(target, StandardCharsets.UTF_8,
                StandardOpenOption.CREATE, StandardOpenOption.WRITE, StandardOpenOption.APPEND);
        } catch (Throwable t) {
            writer = null;
        }
    }

    public void info(String message) {
        log("INFO", message);
    }

    public void warn(String message) {
        log("WARN", message);
    }

    public void error(String message) {
        log("ERROR", message);
    }

    public void log(String level, String message) {
        String line = Instant.now().toString() + " " + level + " " + message;
        synchronized (lock) {
            if (writer == null) {
                return;
            }
            rotateIfNeeded();
            if (writer == null) {
                return;
            }
            try {
                writer.write(line);
                writer.newLine();
                writer.flush();
            } catch (Throwable ignored) {
                // Swallow: logging must never break the agent.
            }
        }
    }

    /** 写之前看一眼文件大小：超了就先轮转再写，避免写到一半切断一行。 */
    private void rotateIfNeeded() {
        if (file == null) {
            return;
        }
        try {
            if (!Files.isRegularFile(file) || Files.size(file) < MAX_BYTES) {
                return;
            }
            closeQuietly();
            for (int i = MAX_BACKUPS - 1; i >= 1; i--) {
                Path from = backup(i);
                Path to = backup(i + 1);
                try {
                    if (Files.exists(from)) {
                        Files.move(from, to, StandardCopyOption.REPLACE_EXISTING);
                    }
                } catch (Throwable ignored) {
                    // 单份移不动就算了，继续尝试后面的。
                }
            }
            try {
                Files.move(file, backup(1), StandardCopyOption.REPLACE_EXISTING);
            } catch (Throwable ignored) {
                // 轮转失败也别丢日志：继续往原文件追加。
            }
            open(file);
        } catch (Throwable ignored) {
            // 轮转异常绝不影响写日志。
        }
    }

    private Path backup(int index) {
        return file.resolveSibling(file.getFileName().toString() + "." + index);
    }

    private void closeQuietly() {
        try {
            if (writer != null) {
                writer.close();
            }
        } catch (Throwable ignored) {
            // Swallow.
        } finally {
            writer = null;
        }
    }

    public void close() {
        synchronized (lock) {
            closeQuietly();
        }
    }
}
