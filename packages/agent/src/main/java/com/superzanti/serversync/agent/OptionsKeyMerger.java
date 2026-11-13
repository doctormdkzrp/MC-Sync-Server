package com.superzanti.serversync.agent;

import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Merges the server copy of a「按项合并」file into the local one, line by line.
 * Originally written for options.txt ("key_" lines); the key rule is now
 * selectable so the same mechanism also works for flat config files
 * (Forge 的 `B:名=值` / NEI 的 `名=值`)。Everything that is not a key line is
 * left byte-for-byte in place, and the file is only rewritten when it really
 * changed.
 */
public final class OptionsKeyMerger {

    public static final class Result {
        public int keyLines;
        public boolean changed;
        public boolean created;
    }

    private OptionsKeyMerger() {
    }

    /** 兼容旧调用：不传 keyStyle 时按「按键行」（key_ 前缀）处理。 */
    public static Result merge(Path local, byte[] serverKeyFile, String prefix, AgentLog log) {
        return merge(local, serverKeyFile, prefix, "", log);
    }

    public static Result merge(Path local, byte[] serverKeyFile, String prefix, String keyStyle, AgentLog log) {
        Result result = new Result();
        try {
            if (local == null) {
                warn(log, "line merge skipped: no local path");
                return result;
            }
            boolean option = isOptionStyle(keyStyle);
            String actualPrefix = prefix == null ? "" : prefix;
            if (!option && actualPrefix.isEmpty()) {
                // 按键行方式必须给前缀，否则每行都是键，没有意义
                actualPrefix = "key_";
            }
            // Latin-1 round-trips arbitrary bytes; key lines themselves are ASCII.
            Map<String, String> serverLines = parseKeyLines(serverKeyFile, actualPrefix, option);

            boolean exists = Files.exists(local);
            if (!exists) {
                if (serverLines.isEmpty()) {
                    return result;
                }
                List<String> createdLines = new ArrayList<>(serverLines.values());
                String content = join(createdLines, "\n", false) + "\n";
                writeAtomic(local, content.getBytes(StandardCharsets.ISO_8859_1));
                result.keyLines = createdLines.size();
                result.changed = true;
                result.created = true;
                info(log, "created " + local.getFileName() + " with " + result.keyLines + " server key lines");
                return result;
            }

            String text = new String(Files.readAllBytes(local), StandardCharsets.ISO_8859_1);
            String separator = text.contains("\r\n") ? "\r\n" : "\n";
            TextLines parsed = split(text);

            List<String> merged = new ArrayList<>();
            Map<String, String> remainingServer = new LinkedHashMap<>(serverLines);
            for (String line : parsed.lines) {
                String key = keyName(line, actualPrefix, option);
                if (key != null) {
                    String serverLine = remainingServer.remove(key);
                    if (serverLine != null) {
                        merged.add(withIndent(line, serverLine));
                        continue;
                    }
                }
                merged.add(line);
            }
            merged.addAll(remainingServer.values());

            String content = join(merged, separator, parsed.trailingNewline);
            result.keyLines = countKeyLines(merged, actualPrefix, option);
            if (content.equals(text)) {
                return result;
            }

            writeAtomic(local, content.getBytes(StandardCharsets.ISO_8859_1));
            result.changed = true;
            info(log, "merged " + local.getFileName() + ", " + result.keyLines + " key lines");
            return result;
        } catch (Throwable t) {
            warn(log, "line merge failed: " + t);
            return new Result();
        }
    }

    private static boolean isOptionStyle(String keyStyle) {
        return keyStyle != null && "option".equalsIgnoreCase(keyStyle.trim());
    }

    private static Map<String, String> parseKeyLines(byte[] serverKeyFile, String prefix, boolean option) {
        Map<String, String> out = new LinkedHashMap<>();
        if (serverKeyFile == null || serverKeyFile.length == 0) {
            return out;
        }
        String text = new String(serverKeyFile, StandardCharsets.ISO_8859_1);
        String[] parts = text.split("\n", -1);
        for (String part : parts) {
            String line = part;
            if (line.endsWith("\r")) {
                line = line.substring(0, line.length() - 1);
            }
            String key = keyName(line, prefix, option);
            if (key != null) {
                out.put(key, line);
            }
        }
        return out;
    }

    /**
     * 取键名；这行不是「键行」时返回 null。
     *
     * prefix 方式（现状，options.txt）：行以 prefix 开头，键名 = 第一个 ':' 或 '=' 之前那段。
     * option 方式（Forge 的 B:名=值 / 普通 名=值）：键名 = 第一个 '=' 之前那段（没有 '=' 才退回 ':' 之前）；
     *   prefix 为空表示不限制行首，非空则要求行以它开头。
     * 两端（Java agent 与 Node 服务端 core.ts 的 keyOf）必须保持同一套规则。
     */
    private static String keyName(String line, String prefix, boolean option) {
        if (line == null) {
            return null;
        }
        // Forge 的 cfg 里选项是缩进的（`    B:名=值`），取键前先去掉行首空白；与服务端 keyOf 同一套规则。
        String t = ltrim(line);
        String p = prefix == null ? "" : prefix;
        if (!p.isEmpty() && !t.startsWith(p)) {
            return null;
        }
        if (p.isEmpty() && !option) {
            return null;
        }
        int colon = t.indexOf(':');
        int equals = t.indexOf('=');
        int cut;
        if (option) {
            cut = equals >= 0 ? equals : colon;
        } else if (colon < 0) {
            cut = equals;
        } else if (equals < 0) {
            cut = colon;
        } else {
            cut = Math.min(colon, equals);
        }
        if (cut <= 0 || cut <= p.length() - 1) {
            return null;
        }
        return t.substring(0, cut);
    }

    private static String ltrim(String line) {
        int i = 0;
        while (i < line.length() && Character.isWhitespace(line.charAt(i))) {
            i++;
        }
        return i == 0 ? line : line.substring(i);
    }

    /** 替换成服务端那行时，保留本地行原本的缩进，别把 cfg 的排版打乱。 */
    private static String withIndent(String localLine, String serverLine) {
        String trimmed = serverLine.trim();
        int i = 0;
        while (i < localLine.length() && Character.isWhitespace(localLine.charAt(i))) {
            i++;
        }
        return i == 0 ? trimmed : localLine.substring(0, i) + trimmed;
    }

    private static int countKeyLines(List<String> lines, String prefix, boolean option) {
        int count = 0;
        for (String line : lines) {
            if (keyName(line, prefix, option) != null) {
                count++;
            }
        }
        return count;
    }

    private static TextLines split(String text) {
        TextLines out = new TextLines();
        if (text.isEmpty()) {
            return out;
        }
        String[] parts = text.split("\n", -1);
        for (String part : parts) {
            String line = part;
            if (line.endsWith("\r")) {
                line = line.substring(0, line.length() - 1);
            }
            out.lines.add(line);
        }
        if (!out.lines.isEmpty() && out.lines.get(out.lines.size() - 1).isEmpty()) {
            out.lines.remove(out.lines.size() - 1);
            out.trailingNewline = true;
        }
        return out;
    }

    private static String join(List<String> lines, String separator, boolean trailingNewline) {
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < lines.size(); i++) {
            if (i > 0) {
                out.append(separator);
            }
            out.append(lines.get(i));
        }
        if (trailingNewline && !lines.isEmpty()) {
            out.append(separator);
        }
        return out.toString();
    }

    private static void writeAtomic(Path target, byte[] data) throws Exception {
        Path absolute = target.toAbsolutePath();
        Path parent = absolute.getParent();
        if (parent != null) {
            Files.createDirectories(parent);
        }
        Path tmp = Files.createTempFile(parent, ".options-", ".tmp");
        boolean moved = false;
        try {
            Files.write(tmp, data);
            try {
                Files.move(tmp, absolute, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException notAtomic) {
                Files.move(tmp, absolute, StandardCopyOption.REPLACE_EXISTING);
            }
            moved = true;
        } finally {
            if (!moved) {
                try {
                    Files.deleteIfExists(tmp);
                } catch (Throwable ignored) {
                    // Swallow cleanup failures.
                }
            }
        }
    }

    private static void info(AgentLog log, String message) {
        if (log != null) {
            log.info(message);
        }
    }

    private static void warn(AgentLog log, String message) {
        if (log != null) {
            log.warn(message);
        }
    }

    private static final class TextLines {
        final List<String> lines = new ArrayList<>();
        boolean trailingNewline;
    }
}
