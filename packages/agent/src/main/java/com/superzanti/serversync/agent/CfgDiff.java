package com.superzanti.serversync.agent;

import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Forge cfg 键级差异（WO-09）。
 *
 * <p>与服务端 {@code packages/server/src/admin/cfgdiff.ts} **必须同一套口径**——
 * 两边算出来不一样，管理台预览与客户端日志就会互相打脸。口径：</p>
 *
 * <ul>
 *   <li>支持嵌套段：{@code [a.b]} 段头（Forge 1.12+）与 {@code 名字 { ... }}（旧写法），
 *       嵌套段用点号连接（与服务端一致）。</li>
 *   <li>类型前缀在**键**上：{@code B:enabled=true}、{@code I:size=4}，前缀不参与比较。</li>
 *   <li>键名可以带引号：{@code "bucketName"=...}。</li>
 *   <li>{@code S:items <} 多行列表：收集到单独一行 {@code >}，按行比较、忽略行尾空白。</li>
 *   <li>浮点按 1e-6 相对误差；布尔只与 0/1 互等（{@code 2} 不等于 {@code true}）；其余逐字比较。</li>
 *   <li>只报两边都有且值不同的键；新增/删除的键不算改写。</li>
 *   <li>输出顺序按「新文件（即将覆盖上去的那份）里的出现顺序」。</li>
 *   <li>二进制 / 非 UTF-8 不做键级比较，调用方报「整文件覆盖」。</li>
 * </ul>
 */
public final class CfgDiff {
    private CfgDiff() {
    }

    /** 一条键级变更。oldValue 是本地现值，newValue 是库里即将覆盖上去的值。 */
    public static final class Change {
        public final String key;
        public final String section;
        public final String oldValue;
        public final String newValue;

        Change(String key, String section, String oldValue, String newValue) {
            this.key = key;
            this.section = section == null ? "" : section;
            this.oldValue = oldValue == null ? "" : oldValue;
            this.newValue = newValue == null ? "" : newValue;
        }

        @Override
        public String toString() {
            return key + ": " + oldValue + " -> " + newValue;
        }
    }

    /** 一条解析出来的配置项。 */
    static final class Entry {
        final String section;
        final String name;
        final String value;

        Entry(String section, String name, String value) {
            this.section = section == null ? "" : section;
            this.name = name == null ? "" : name;
            this.value = value == null ? "" : value;
        }

        String fullKey() {
            return section.isEmpty() ? name : section + "." + name;
        }
    }

    /**
     * 比较两份 cfg 文本（{@code before} = 本地现状，{@code after} = 即将覆盖上去的）。
     * 任一侧不是 UTF-8 文本就返回 {@code null}，调用方按「整文件覆盖」记。
     */
    public static List<Change> diffText(byte[] before, byte[] after) {
        String beforeText = decodeUtf8(before);
        String afterText = decodeUtf8(after);
        if (beforeText == null || afterText == null) {
            return null;
        }
        return diffText(beforeText, afterText);
    }

    public static List<Change> diffText(String before, String after) {
        List<Entry> b = parse(before);
        List<Entry> a = parse(after);
        if (b == null || a == null) {
            return null;
        }
        Map<String, Entry> beforeByKey = new LinkedHashMap<>();
        for (Entry entry : b) {
            beforeByKey.put(entry.fullKey(), entry);
        }
        Map<String, Integer> nameCounts = new HashMap<>();
        for (Entry entry : b) {
            nameCounts.merge(entry.name, 1, Integer::sum);
        }
        for (Entry entry : a) {
            nameCounts.merge(entry.name, 1, Integer::sum);
        }
        Set<String> afterKeys = new HashSet<>();
        for (Entry entry : a) {
            afterKeys.add(entry.fullKey());
        }

        List<Change> changes = new ArrayList<>();
        for (Entry entry : a) {
            Entry old = beforeByKey.get(entry.fullKey());
            if (old == null) {
                continue;
            }
            if (valuesEqual(old.value, entry.value)) {
                continue;
            }
            String display = nameCounts.getOrDefault(entry.name, 0) == 1 ? entry.name : entry.fullKey();
            changes.add(new Change(display, entry.section, old.value, entry.value));
        }
        return changes;
    }

    /** 解析成有序条目表；含 NUL 或结构坏掉返回 null。 */
    static List<Entry> parse(String text) {
        if (text == null || text.indexOf('\0') >= 0) {
            return null;
        }
        String body = text.startsWith("\uFEFF") ? text.substring(1) : text;
        String[] lines = body.split("\r?\n", -1);
        List<Entry> out = new ArrayList<>();
        String[] bracketPath = new String[0];
        List<String> braceStack = new ArrayList<>();

        for (int i = 0; i < lines.length; i++) {
            String t = lines[i].trim();
            if (t.isEmpty() || t.startsWith("#") || t.startsWith("//")) {
                continue;
            }
            if (t.startsWith("[") && t.endsWith("]")) {
                String inner = t.substring(1, t.length() - 1).trim();
                StringBuilder buf = new StringBuilder();
                for (String part : inner.split("\\.")) {
                    String p = part.trim();
                    if (p.isEmpty()) {
                        continue;
                    }
                    if (buf.length() > 0) {
                        buf.append('.');
                    }
                    buf.append(p);
                }
                bracketPath = buf.length() == 0 ? new String[0] : buf.toString().split("\\.");
                braceStack.clear();
                continue;
            }
            if (t.equals("}")) {
                if (!braceStack.isEmpty()) {
                    braceStack.remove(braceStack.size() - 1);
                }
                continue;
            }
            if (t.endsWith("{")) {
                braceStack.add(t.substring(0, t.length() - 1).trim());
                continue;
            }

            // 多行列表：`S:items <`（没有 `=`）
            if (t.endsWith("<") && t.indexOf('=') < 0) {
                String keyPart = t.substring(0, t.length() - 1).trim();
                List<String> items = new ArrayList<>();
                boolean closed = false;
                for (int j = i + 1; j < lines.length; j++) {
                    String item = lines[j].trim();
                    i = j;
                    if (item.equals(">")) {
                        closed = true;
                        break;
                    }
                    items.add(item);
                }
                if (!closed) {
                    continue;
                }
                String key = stripTypePrefix(unquote(keyPart));
                if (key.isEmpty()) {
                    continue;
                }
                out.add(new Entry(currentSection(bracketPath, braceStack), key, "<" + String.join("\n", items) + ">"));
                continue;
            }

            int eq = t.indexOf('=');
            if (eq < 0) {
                continue;
            }
            String key = stripTypePrefix(unquote(t.substring(0, eq)));
            if (key.isEmpty()) {
                continue;
            }
            out.add(new Entry(currentSection(bracketPath, braceStack), key, t.substring(eq + 1).trim()));
        }
        return out;
    }

    private static String currentSection(String[] bracketPath, List<String> braceStack) {
        if (bracketPath.length > 0) {
            return String.join(".", bracketPath);
        }
        List<String> parts = new ArrayList<>();
        for (String part : braceStack) {
            if (!part.isEmpty()) {
                parts.add(part);
            }
        }
        return String.join(".", parts);
    }

    private static String stripTypePrefix(String raw) {
        String key = raw.trim();
        if (key.length() > 2 && key.charAt(1) == ':'
            && "BSID".indexOf(key.charAt(0)) >= 0) {
            return key.substring(2).trim();
        }
        return key;
    }

    private static String unquote(String raw) {
        String value = raw.trim();
        if (value.length() >= 2 && value.charAt(0) == '"' && value.charAt(value.length() - 1) == '"') {
            return value.substring(1, value.length() - 1);
        }
        return value;
    }

    /**
     * 两个值是否「等价」。布尔只与 0/1 互等——{@code 2} 与 {@code true} 不相等，
     * 因为 Forge 里 {@code B:} 项写 {@code 2} 是坏配置，不能当布尔抹平掉。
     */
    public static boolean valuesEqual(String before, String after) {
        List<String> beforeList = parseList(before);
        List<String> afterList = parseList(after);
        if (beforeList != null && afterList != null) {
            return beforeList.equals(afterList);
        }
        if (beforeList != null || afterList != null) {
            return false;
        }

        String b = unquote(before);
        String a = unquote(after);
        if (b.equals(a)) {
            return true;
        }

        Boolean bb = boolOf(b);
        Boolean ab = boolOf(a);
        if (bb != null || ab != null) {
            if (bb == null || ab == null) {
                return false;
            }
            return bb.equals(ab);
        }

        Double x = number(b);
        Double y = number(a);
        if (x != null && y != null) {
            double scale = Math.max(Math.max(Math.abs(x), Math.abs(y)), 1.0);
            return Math.abs(x - y) <= 1e-6 * scale;
        }
        return false;
    }

    private static List<String> parseList(String raw) {
        if (raw == null) {
            return null;
        }
        String v = raw.trim();
        if (!v.startsWith("<") || !v.endsWith(">")) {
            return null;
        }
        List<String> items = new ArrayList<>();
        for (String part : v.substring(1, v.length() - 1).split("\r?\n", -1)) {
            String trimmed = part.trim();
            if (!trimmed.isEmpty()) {
                items.add(trimmed);
            }
        }
        return items;
    }

    private static Boolean boolOf(String value) {
        String v = value.trim().toLowerCase();
        if (v.equals("true") || v.equals("1")) {
            return Boolean.TRUE;
        }
        if (v.equals("false") || v.equals("0")) {
            return Boolean.FALSE;
        }
        return null;
    }

    private static Double number(String value) {
        String v = value.trim();
        if (v.isEmpty()) {
            return null;
        }
        if (!v.matches("[+-]?(\\d+(\\.\\d*)?|\\.\\d+)([eE][+-]?\\d+)?")) {
            return null;
        }
        try {
            return Double.parseDouble(v);
        } catch (NumberFormatException e) {
            return null;
        }
    }

    /** 严格 UTF-8 解码；含 NUL 或非法序列返回 null（调用方报整文件覆盖）。 */
    public static String decodeUtf8(byte[] bytes) {
        if (bytes == null) {
            return null;
        }
        if (bytes.length == 0) {
            return "";
        }
        for (byte b : bytes) {
            if (b == 0) {
                return null;
            }
        }
        CharsetDecoder decoder = StandardCharsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT);
        try {
            return decoder.decode(ByteBuffer.wrap(bytes)).toString();
        } catch (CharacterCodingException e) {
            return null;
        }
    }
}
