package com.superzanti.serversync.agent;

import com.eclipsesource.json.Json;
import com.eclipsesource.json.JsonArray;
import com.eclipsesource.json.JsonObject;
import com.eclipsesource.json.JsonValue;

import java.io.Reader;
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
 * Reads and atomically writes the local sync state file.
 */
public class StateStore {
    public static class State {
        public int version = 0;
        public String alignedAt = "";
        public String profile = "";
        public int downloaded = 0;
        public int deleted = 0;
        /**
         * 上一轮没删掉的文件（相对实例根的 rel path）。下一次启动的阻塞阶段最先重试这批文件：
         * 删不掉就该在玩家还没进游戏时再试一次，而不是等游戏又占了句柄。
         */
        public List<String> pendingDeletes = new ArrayList<>();
        /**
         * 上一轮上传失败、还没送出去的 union 文件（实例相对 rel path -> 当时算出的 sha256）。
         * 退出时断网/超时都会落到这里，下一次启动的阻塞阶段最先补传；补传成功即移除。
         *
         * <p>存 hash 不只是为了去重：补传时内容已被玩家改过就说明这份 pending 过期了，
         * 交给正常提交逻辑按新内容处理，不必硬塞旧内容上去。</p>
         */
        public Map<String, String> pendingSubmits = new LinkedHashMap<>();
        /**
         * 上一次「启动前上传」成功的时间（epoch millis，WO-10）。
         * 0 表示从没传过 —— 首次要全传。mtime 晚于它才视为「上次会话改过、还没传」。
         */
        public long lastUploadedAt = 0L;
    }

    private final Path file;
    private final AgentLog log;

    public StateStore(Path file, AgentLog log) {
        this.file = file;
        this.log = log;
    }

    public State read() {
        State state = new State();
        if (file == null || !Files.isRegularFile(file)) {
            return state;
        }
        try (Reader reader = Files.newBufferedReader(file)) {
            JsonValue rootValue = Json.parse(reader);
            if (rootValue == null || !rootValue.isObject()) {
                return state;
            }
            JsonObject root = rootValue.asObject();
            state.version = getInt(root, "version", 0);
            state.alignedAt = getString(root, "alignedAt", "");
            state.profile = getString(root, "profile", "");
            state.downloaded = getInt(root, "downloaded", 0);
            state.deleted = getInt(root, "deleted", 0);
            state.pendingDeletes = getStringList(root, "pendingDeletes");
            state.pendingSubmits = getStringMap(root, "pendingSubmits");
            state.lastUploadedAt = getLong(root, "lastUploadedAt", 0L);
            return state;
        } catch (Throwable t) {
            log.warn("state read failed: " + t);
            return new State();
        }
    }

    public void write(State state) {
        if (file == null) {
            return;
        }
        try {
            Path parent = file.toAbsolutePath().getParent();
            if (parent != null) {
                Files.createDirectories(parent);
            }
            JsonObject root = new JsonObject();
            root.add("version", state.version);
            root.add("alignedAt", state.alignedAt == null ? "" : state.alignedAt);
            root.add("profile", state.profile == null ? "" : state.profile);
            root.add("downloaded", state.downloaded);
            root.add("deleted", state.deleted);
            JsonArray pending = new JsonArray();
            if (state.pendingDeletes != null) {
                for (String path : state.pendingDeletes) {
                    if (path != null && !path.isEmpty()) {
                        pending.add(path);
                    }
                }
            }
            root.add("pendingDeletes", pending);
            JsonObject pendingSubmits = new JsonObject();
            if (state.pendingSubmits != null) {
                for (Map.Entry<String, String> entry : state.pendingSubmits.entrySet()) {
                    String path = entry.getKey();
                    if (path == null || path.isEmpty()) {
                        continue;
                    }
                    String hash = entry.getValue();
                    pendingSubmits.add(path, hash == null ? "" : hash);
                }
            }
            root.add("pendingSubmits", pendingSubmits);
            root.add("lastUploadedAt", state.lastUploadedAt);
            String json = root.toString();

            Path tmp = file.resolveSibling(file.getFileName().toString() + ".tmp");
            Files.write(tmp, json.getBytes(StandardCharsets.UTF_8));
            try {
                Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException notAtomic) {
                Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (Throwable t) {
            log.warn("state write failed: " + t);
        }
    }

    private static int getInt(JsonObject object, String name, int fallback) {
        JsonValue value = object.get(name);
        if (value == null || value.isNull() || !value.isNumber()) {
            return fallback;
        }
        try {
            return value.asInt();
        } catch (Throwable t) {
            return fallback;
        }
    }

    private static String getString(JsonObject object, String name, String fallback) {
        JsonValue value = object.get(name);
        if (value == null || value.isNull() || !value.isString()) {
            return fallback;
        }
        return value.asString();
    }

    private static long getLong(JsonObject object, String name, long fallback) {
        JsonValue value = object.get(name);
        if (value == null || value.isNull() || !value.isNumber()) {
            return fallback;
        }
        try {
            return value.asLong();
        } catch (Throwable t) {
            return fallback;
        }
    }

    private static List<String> getStringList(JsonObject object, String name) {
        List<String> values = new ArrayList<>();
        JsonValue value = object.get(name);
        if (value == null || value.isNull() || !value.isArray()) {
            return values;
        }
        for (JsonValue element : value.asArray()) {
            if (element != null && element.isString()) {
                String text = element.asString();
                if (text != null && !text.isEmpty()) {
                    values.add(text);
                }
            }
        }
        return values;
    }

    private static Map<String, String> getStringMap(JsonObject object, String name) {
        Map<String, String> values = new LinkedHashMap<>();
        JsonValue value = object.get(name);
        if (value == null || value.isNull() || !value.isObject()) {
            return values;
        }
        for (com.eclipsesource.json.JsonObject.Member member : value.asObject()) {
            if (member == null || member.getName() == null) {
                continue;
            }
            String key = member.getName();
            if (key.isEmpty()) {
                continue;
            }
            JsonValue memberValue = member.getValue();
            String hash = memberValue != null && memberValue.isString() ? memberValue.asString() : "";
            values.put(key, hash == null ? "" : hash);
        }
        return values;
    }
}
