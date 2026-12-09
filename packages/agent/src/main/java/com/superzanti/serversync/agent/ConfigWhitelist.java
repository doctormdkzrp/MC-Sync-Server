package com.superzanti.serversync.agent;

import java.util.List;

/**
 * config 同步白名单匹配（WO-09）。
 *
 * <p>与服务端 {@code packages/server/src/whitelist.ts} 同一套口径：
 * 元素是**相对 config 目录**的 POSIX 路径，`*` 只通配同一层（不跨 `/`），
 * 路径段数必须相等，比较大小写不敏感。</p>
 *
 * <p>为什么两边各写一份：agent 不依赖服务端代码，而口径必须一致，
 * 两边测试用同一组用例（{@code ConfigWhitelistTest} / {@code whitelist.test.ts}）。</p>
 */
public final class ConfigWhitelist {
    private ConfigWhitelist() {
    }

    /** 单层通配：`*` 匹配该层内任意字符（不跨 `/`）。 */
    public static boolean segmentMatch(String pattern, String text) {
        if (pattern == null || text == null) {
            return false;
        }
        if (pattern.equals("*")) {
            return true;
        }
        if (pattern.indexOf('*') < 0) {
            return pattern.equalsIgnoreCase(text);
        }
        StringBuilder regex = new StringBuilder();
        String[] parts = pattern.split("\\*", -1);
        for (int i = 0; i < parts.length; i++) {
            if (i > 0) {
                regex.append("[^/]*");
            }
            if (!parts[i].isEmpty()) {
                regex.append(java.util.regex.Pattern.quote(parts[i]));
            }
        }
        return java.util.regex.Pattern.compile(regex.toString(), java.util.regex.Pattern.CASE_INSENSITIVE)
            .matcher(text).matches();
    }

    /** 一条白名单是否命中某路径；两侧都可带 `config/` 前缀。 */
    public static boolean whitelistMatch(String pattern, String relPath) {
        String p = normalize(pattern);
        if (p.isEmpty() || "config".equals(p)) {
            return false;
        }
        if (p.startsWith("config/")) {
            p = p.substring("config/".length());
        }
        String rel = normalize(relPath);
        if (rel.isEmpty() || "config".equals(rel)) {
            return false;
        }
        if (rel.startsWith("config/")) {
            rel = rel.substring("config/".length());
        }
        String[] ps = p.split("/", -1);
        String[] rs = rel.split("/", -1);
        if (ps.length != rs.length) {
            return false;
        }
        for (int i = 0; i < ps.length; i++) {
            if (!segmentMatch(ps[i], rs[i])) {
                return false;
            }
        }
        return true;
    }

    /** 命中任意一条即算白名单内。null 或空列表一律 false（空列表 = 不同步任何 config）。 */
    public static boolean matchesAny(List<String> whitelist, String relPath) {
        if (whitelist == null || whitelist.isEmpty()) {
            return false;
        }
        for (String pattern : whitelist) {
            if (pattern != null && whitelistMatch(pattern, relPath)) {
                return true;
            }
        }
        return false;
    }

    /** 反斜杠转正、去重复斜杠、去前导 `./`；不做大小写变换。 */
    static String normalize(String value) {
        if (value == null) {
            return "";
        }
        String out = value.trim().replace('\\', '/').replaceAll("/{2,}", "/");
        while (out.startsWith("./")) {
            out = out.substring(2);
        }
        while (out.startsWith("/")) {
            out = out.substring(1);
        }
        return out;
    }
}
