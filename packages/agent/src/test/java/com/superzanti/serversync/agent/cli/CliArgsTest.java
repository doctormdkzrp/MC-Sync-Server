package com.superzanti.serversync.agent.cli;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

public class CliArgsTest {

    @Test
    @DisplayName("No arguments shows usage without reporting an error")
    void noArgumentsIsHelp() {
        CliArgs args = CliArgs.parse(new String[0]);
        assertEquals(CliArgs.Command.HELP, args.command);
        assertFalse(args.hasErrors());
    }

    @Test
    @DisplayName("Each subcommand is recognised")
    void parsesSubcommands() {
        assertEquals(CliArgs.Command.SYNC, CliArgs.parse(new String[]{"sync"}).command);
        assertEquals(CliArgs.Command.INIT, CliArgs.parse(new String[]{"init"}).command);
        assertEquals(CliArgs.Command.DOCTOR, CliArgs.parse(new String[]{"doctor"}).command);
        assertEquals(CliArgs.Command.VERSION, CliArgs.parse(new String[]{"version"}).command);
        assertEquals(CliArgs.Command.VERSION, CliArgs.parse(new String[]{"--version"}).command);
        assertEquals(CliArgs.Command.HELP, CliArgs.parse(new String[]{"--help"}).command);
    }

    @Test
    @DisplayName("Command token is case insensitive so \"SYNC\" from a script works")
    void subcommandIsCaseInsensitive() {
        assertEquals(CliArgs.Command.SYNC, CliArgs.parse(new String[]{"SYNC"}).command);
        assertEquals(CliArgs.Command.DOCTOR, CliArgs.parse(new String[]{"Doctor"}).command);
    }

    @Test
    @DisplayName("A misspelled subcommand is a configuration error, not an implicit sync")
    void unknownSubcommandIsError() {
        CliArgs args = CliArgs.parse(new String[]{"synk"});
        assertEquals(CliArgs.Command.HELP, args.command);
        assertTrue(args.hasErrors());
        assertTrue(args.errors.get(0).contains("未知子命令"), args.errors.get(0));
    }

    @Test
    @DisplayName("Options given without a subcommand report the missing command")
    void optionsWithoutCommandIsError() {
        CliArgs args = CliArgs.parse(new String[]{"--dry-run"});
        assertTrue(args.hasErrors());
        assertTrue(args.errors.get(0).contains("缺少子命令"), args.errors.get(0));
    }

    @Test
    @DisplayName("Separated and inline option values both parse")
    void parsesSeparatedAndInlineValues() {
        CliArgs separated = CliArgs.parse(new String[]{
            "sync", "--config", "C:\\inst\\agent.json", "--max-seconds", "180"});
        assertEquals("C:\\inst\\agent.json", separated.configPath);
        assertEquals(Integer.valueOf(180), separated.maxSeconds);
        assertFalse(separated.hasErrors());

        CliArgs inline = CliArgs.parse(new String[]{
            "sync", "--config=C:\\inst\\agent.json", "--max-seconds=180"});
        assertEquals("C:\\inst\\agent.json", inline.configPath);
        assertEquals(Integer.valueOf(180), inline.maxSeconds);
        assertFalse(inline.hasErrors());
    }

    @Test
    @DisplayName("-c is accepted as shorthand for --config")
    void parsesConfigShorthand() {
        CliArgs args = CliArgs.parse(new String[]{"doctor", "-c", "cfg.json"});
        assertEquals("cfg.json", args.configPath);
        assertEquals(CliArgs.Command.DOCTOR, args.command);
    }

    @Test
    @DisplayName("--dry-run defaults to true and accepts an explicit false")
    void parsesDryRun() {
        assertNull(CliArgs.parse(new String[]{"sync"}).dryRun);
        assertEquals(Boolean.TRUE, CliArgs.parse(new String[]{"sync", "--dry-run"}).dryRun);
        assertEquals(Boolean.FALSE, CliArgs.parse(new String[]{"sync", "--dry-run=false"}).dryRun);
        assertEquals(Boolean.FALSE, CliArgs.parse(new String[]{"sync", "--dry-run=no"}).dryRun);
    }

    @Test
    @DisplayName("--json is a flag")
    void parsesJsonFlag() {
        assertFalse(CliArgs.parse(new String[]{"version"}).json);
        assertTrue(CliArgs.parse(new String[]{"version", "--json"}).json);
    }

    @Test
    @DisplayName("init options are collected")
    void parsesInitOptions() {
        CliArgs args = CliArgs.parse(new String[]{
            "init",
            "--server-url", "http://10.0.0.5:38080",
            "--instance", "D:\\instances\\GTNH",
            "--token", "abc123",
            "--profile", "Fgod",
            "--pack", "GTNH",
            "--force"});
        assertFalse(args.hasErrors(), String.valueOf(args.errors));
        assertEquals("http://10.0.0.5:38080", args.serverUrl);
        assertEquals("D:\\instances\\GTNH", args.instancePath);
        assertEquals("abc123", args.submitToken);
        assertEquals("Fgod", args.profile);
        assertEquals("GTNH", args.pack);
        assertTrue(args.force);
    }

    @Test
    @DisplayName("--instance-path is an alias of --instance")
    void parsesInstancePathAlias() {
        CliArgs args = CliArgs.parse(new String[]{"init", "--instance-path", "D:\\x"});
        assertEquals("D:\\x", args.instancePath);
    }

    @Test
    @DisplayName("--loader is parsed and unknown loaders are rejected")
    void parsesLoader() {
        CliArgs fabric = CliArgs.parse(new String[]{"init", "--loader", "fabric"});
        assertFalse(fabric.hasErrors(), String.valueOf(fabric.errors));
        assertEquals("fabric", fabric.loader);

        CliArgs bad = CliArgs.parse(new String[]{"init", "--loader", "rift"});
        assertTrue(bad.hasErrors());
        assertTrue(bad.errors.get(0).contains("未知加载器"), bad.errors.get(0));
    }

    @Test
    @DisplayName("An unknown option is reported instead of silently ignored")
    void unknownOptionIsError() {
        CliArgs args = CliArgs.parse(new String[]{"sync", "--nope"});
        assertTrue(args.hasErrors());
        assertTrue(args.errors.get(0).contains("未知选项"), args.errors.get(0));
    }

    @Test
    @DisplayName("An option at the end without a value is reported")
    void missingValueIsError() {
        CliArgs args = CliArgs.parse(new String[]{"sync", "--config"});
        assertTrue(args.hasErrors());
        assertTrue(args.errors.get(0).contains("缺少取值"), args.errors.get(0));
    }

    @Test
    @DisplayName("Non numeric --max-seconds is reported")
    void badMaxSecondsIsError() {
        CliArgs args = CliArgs.parse(new String[]{"sync", "--max-seconds", "abc"});
        assertTrue(args.hasErrors());
        assertTrue(args.errors.get(0).contains("不是整数"), args.errors.get(0));

        CliArgs zero = CliArgs.parse(new String[]{"sync", "--max-seconds", "0"});
        assertTrue(zero.hasErrors());
        assertTrue(zero.errors.get(0).contains("必须为正整数"), zero.errors.get(0));
    }

    @Test
    @DisplayName("A stray positional argument is reported")
    void extraPositionalIsError() {
        CliArgs args = CliArgs.parse(new String[]{"sync", "extra"});
        assertTrue(args.hasErrors());
        assertTrue(args.errors.get(0).contains("多余的参数"), args.errors.get(0));
    }

    @Test
    @DisplayName("--help wins over any other parse problem")
    void helpClearsErrors() {
        CliArgs args = CliArgs.parse(new String[]{"sync", "--nope", "--help"});
        assertEquals(CliArgs.Command.HELP, args.command);
        assertFalse(args.hasErrors());
    }

    @Test
    @DisplayName("--upload-only parses alongside --upload-pending without conflict")
    void uploadOnlyAndUploadPendingCoexist() {
        CliArgs args = CliArgs.parse(new String[]{
            "sync", "--upload-only", "--upload-pending", "--no-gui"});
        assertFalse(args.hasErrors(), String.valueOf(args.errors));
        assertTrue(args.uploadOnly);
        assertTrue(args.uploadPending);
        assertTrue(args.noGui);
        CliArgs only = CliArgs.parse(new String[]{"sync", "--upload-only"});
        assertTrue(only.uploadOnly);
        assertFalse(only.uploadPending);
    }

    @Test
    @DisplayName("Usage text lists every command and exit code")
    void usageMentionsCommandsAndExitCodes() {
        String usage = CliArgs.usage();
        for (String command : new String[]{"sync", "init", "doctor", "version"}) {
            assertTrue(usage.contains(command), "usage should mention " + command);
        }
        assertTrue(usage.contains("退出码"));
    }
}
