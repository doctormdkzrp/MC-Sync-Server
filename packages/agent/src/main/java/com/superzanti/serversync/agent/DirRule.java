package com.superzanti.serversync.agent;

/**
 * A directory rule from the manifest "dirs" array.
 */
public class DirRule {
    public String path = "";
    public String repoPath = "";
    public String localPath = "";
    public String tier = "";
    public String owner = "";
    public String mode = "";
    public boolean perAccount = false;
    public String linePrefix = "";
    /** line-union 取键方式：prefix=按键行（现状 options.txt）；option=按第一个 = 取键（Forge 的 B:名=值）。空=prefix。 */
    public String keyStyle = "";

    public boolean isAuthoritativeMirror() {
        return "authoritative".equalsIgnoreCase(tier) && "mirror".equalsIgnoreCase(mode);
    }

    public boolean isUnion() {
        return "union".equalsIgnoreCase(tier);
    }

    public boolean isLineUnion() {
        return "line-union".equalsIgnoreCase(mode);
    }
}
