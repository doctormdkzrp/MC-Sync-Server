package com.superzanti.serversync.agent;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * state.json 里的 {@code lastUploadedAt}（WO-10）：读写、缺省、与老字段共存。
 */
public class StateStoreUploadStampTest {

    private static StateStore store(Path file) {
        return new StateStore(file, new AgentLog(null));
    }

    @Test
    @DisplayName("lastUploadedAt 写进去能读回来")
    void roundTrip(@TempDir Path tmp) {
        Path stateFile = tmp.resolve("state.json");
        StateStore store = store(stateFile);

        StateStore.State state = new StateStore.State();
        state.version = 42;
        state.lastUploadedAt = 1_765_000_000_123L;
        store.write(state);

        StateStore.State read = store.read();
        assertEquals(1_765_000_000_123L, read.lastUploadedAt);
        assertEquals(42, read.version);
    }

    @Test
    @DisplayName("没有 state.json 时 lastUploadedAt 缺省为 0（首次全传）")
    void missingFileDefaultsToZero(@TempDir Path tmp) {
        assertEquals(0L, store(tmp.resolve("nope.json")).read().lastUploadedAt);
    }

    @Test
    @DisplayName("老版本的 state.json（没有这个字段）读出来是 0，其它字段不受影响")
    void oldStateFileTolerated(@TempDir Path tmp) throws Exception {
        Path stateFile = tmp.resolve("state.json");
        Files.write(stateFile, ("{\"version\":7,\"profile\":\"default\",\"downloaded\":3,\"deleted\":1,"
            + "\"pendingDeletes\":[\"mods/old.jar\"],\"pendingSubmits\":{\"journeymap/a.txt\":\"abc\"}}")
            .getBytes(StandardCharsets.UTF_8));

        StateStore.State read = store(stateFile).read();
        assertEquals(0L, read.lastUploadedAt);
        assertEquals(7, read.version);
        assertEquals(3, read.downloaded);
        assertEquals(1, read.pendingDeletes.size());
        assertEquals("abc", read.pendingSubmits.get("journeymap/a.txt"));
    }

    @Test
    @DisplayName("写回时不认识的值不会丢：pendingDeletes / pendingSubmits / profile 都在")
    void writePreservesOtherFields(@TempDir Path tmp) {
        Path stateFile = tmp.resolve("state.json");
        StateStore store = store(stateFile);

        StateStore.State state = new StateStore.State();
        state.version = 9;
        state.profile = "default";
        state.pendingDeletes.add("mods/locked.jar");
        state.pendingSubmits.put("journeymap/b.txt", "hash");
        state.lastUploadedAt = 1000L;
        store.write(state);

        String json = new String(readAll(stateFile), StandardCharsets.UTF_8);
        assertTrue(json.contains("\"lastUploadedAt\":1000"), json);
        assertTrue(json.contains("mods/locked.jar"), json);
        assertTrue(json.contains("journeymap/b.txt"), json);
    }

    private static byte[] readAll(Path file) {
        try {
            return Files.readAllBytes(file);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }
}
