import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmp } from "./tmp.js";

import { DirRule, ServerConfig } from "../src/config.js";
import { SyncCore } from "../src/core.js";
import { AdminStore } from "../src/admin/store.js";
import { McInstance } from "../src/admin/mcinstance.js";
import { buildApp } from "../src/server.js";
import {
  hasPrelaunchCommand,
  jvmAgentArg,
  patchInstanceCfg,
  patchJvmArgs,
  posixInstallScript,
  prelaunchCommandLine,
  readIniValue,
  toIniPath,
  windowsInstallScript,
} from "../src/admin/agentSetup.js";

const CFG = `[General]
InstanceType=OneSix
name=GTNH
JvmArgs=-Xmx6G -XX:+UseG1GC
OverrideJavaArgs=true
[UI]
LaunchMaximized=false
`;

// --- 纯函数：instance.cfg 补丁 ----------------------------------------------

test("instance.cfg：PreLaunchCommand 插进 [General] 段，不落到 [UI] 里", () => {
  const line = prelaunchCommandLine("E:\\PrismLauncher\\instances\\GTNH");
  assert.equal(line, 'cmd /c "E:/PrismLauncher/instances/GTNH/.mcsync/mcsync-prelaunch.cmd"');
  const patched = patchInstanceCfg(CFG, "PreLaunchCommand", line);
  assert.equal(patched.changed, true);
  const lines = patched.content.split("\n");
  const general = lines.indexOf("[General]");
  const ui = lines.indexOf("[UI]");
  const keyLine = lines.findIndex((l) => l.startsWith("PreLaunchCommand="));
  assert.ok(keyLine > general, "必须落在 [General] 段头之后");
  assert.ok(keyLine < ui, "必须落在 [UI] 段之前");
  assert.equal(lines[keyLine], patched.line);
});

test("instance.cfg：原有 JvmArgs / OverrideJavaArgs 一字不动", () => {
  const patched = patchInstanceCfg(CFG, "PreLaunchCommand", 'cmd /c "X:/.mcsync/mcsync-prelaunch.cmd"');
  assert.equal(readIniValue(patched.content, "JvmArgs"), "-Xmx6G -XX:+UseG1GC");
  assert.equal(readIniValue(patched.content, "OverrideJavaArgs"), "true");
  assert.equal(hasPrelaunchCommand(patched.content), true);
});

test("instance.cfg：已有同值时不改（重复安装不产生新备份的依据）", () => {
  const once = patchInstanceCfg(CFG, "PreLaunchCommand", 'cmd /c "X:/.mcsync/mcsync-prelaunch.cmd"');
  const twice = patchInstanceCfg(once.content, "PreLaunchCommand", 'cmd /c "X:/.mcsync/mcsync-prelaunch.cmd"');
  assert.equal(twice.changed, false);
  assert.equal(twice.content, once.content);
  const count = twice.content.split("\n").filter((l) => l.startsWith("PreLaunchCommand=")).length;
  assert.equal(count, 1, "不许出现重复行");
});

test("instance.cfg：值变了就原地替换，不新增行", () => {
  const once = patchInstanceCfg(CFG, "PreLaunchCommand", 'cmd /c "OLD/.mcsync/mcsync-prelaunch.cmd"');
  const twice = patchInstanceCfg(once.content, "PreLaunchCommand", 'cmd /c "NEW/.mcsync/mcsync-prelaunch.cmd"');
  assert.equal(twice.changed, true);
  const count = twice.content.split("\n").filter((l) => l.startsWith("PreLaunchCommand=")).length;
  assert.equal(count, 1);
  assert.ok(twice.content.includes("NEW/.mcsync/mcsync-prelaunch.cmd"));
});

test("instance.cfg：[General] 段整个没了就重建在最前面，绝不塞进 [UI]", () => {
  const noGeneral = "[UI]\nLaunchMaximized=false\n";
  const patched = patchInstanceCfg(noGeneral, "PreLaunchCommand", 'cmd /c "X:/.mcsync/mcsync-prelaunch.cmd"');
  const lines = patched.content.split("\n");
  assert.equal(lines[0], "[General]");
  assert.ok(lines[1].startsWith("PreLaunchCommand="));
  assert.ok(lines.indexOf("[UI]") > 1, "[UI] 必须排在 [General] 之后");
});

test("instance.cfg：CRLF 文件保持 CRLF", () => {
  const crlf = CFG.replace(/\n/g, "\r\n");
  const patched = patchInstanceCfg(crlf, "PreLaunchCommand", 'cmd /c "X:/.mcsync/mcsync-prelaunch.cmd"');
  assert.ok(patched.content.includes("\r\n"));
  assert.ok(!/[^\r]\n/.test(patched.content), "不该混进裸 LF");
});

test("instance.cfg：-javaagent 追加进 JvmArgs 且幂等", () => {
  const arg = jvmAgentArg("E:\\inst\\gtnh-sync-agent.jar", "E:\\inst\\.mcsync\\agent-config.json");
  assert.equal(arg, "-javaagent:E:/inst/gtnh-sync-agent.jar=E:/inst/.mcsync/agent-config.json");
  const once = patchJvmArgs(CFG, arg);
  assert.ok(readIniValue(once.content, "JvmArgs")!.endsWith(arg));
  const twice = patchJvmArgs(once.content, arg);
  assert.equal(twice.changed, false);
});

test("路径一律转正斜杠（Prism 把反斜杠当转义）", () => {
  assert.equal(toIniPath("E:\\PrismLauncher\\instances\\GTNH"), "E:/PrismLauncher/instances/GTNH");
  assert.ok(!prelaunchCommandLine("E:\\X").includes("\\"));
});

// --- 生成的一键安装脚本 -----------------------------------------------------

test("Windows 一键安装脚本：默认写 PreLaunchCommand，保留 -Mode javaagent", () => {
  const body = windowsInstallScript({ serverUrl: "http://192.168.50.203:38080" });
  assert.ok(body.includes("PreLaunchCommand"), "要写启动前命令");
  assert.ok(body.includes("[General]"), "要认 [General] 段");
  assert.ok(body.includes("-Mode javaagent") || body.includes('"javaagent"'), "旧接法要留成可选项");
  assert.ok(body.includes("bak-mcsync-"), "写前要备份");
  assert.ok(body.includes("exit 3"), "校验失败要非 0 退出");
  assert.ok(body.includes("192.168.50.203:38080"), "要带服务端地址");
  assert.ok(body.startsWith("\ufeff"), "PowerShell 5.1 读中文要 BOM");
});

test("Linux/macOS 一键安装脚本：给出 instance.cfg 里要加的那一行", () => {
  const body = posixInstallScript({ serverUrl: "http://192.168.50.203:38080" });
  assert.ok(body.includes("PreLaunchCommand="));
  assert.ok(body.includes("instance.cfg"));
  assert.ok(body.includes("mcsync-prelaunch.sh"));
});

// --- 端点：/api/agent/install 与 /api/agent/prelaunch -----------------------

const DIRS: DirRule[] = [{ path: "mods", tier: "authoritative", owner: "both", mode: "mirror", exclude: [] }];

function makeApp() {
  const tmp = mkTmp("mc-sync-agentsetup-");
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repo, "mods"), { recursive: true });
  const cfg: ServerConfig = {
    repo_root: repo,
    dirs: DIRS,
    listen: { host: "127.0.0.1", port: 0 },
    submit_token: "t",
    admin: { enabled: true, token: "" },
  };
  const store = new AdminStore(tmp, repo, [], cfg.admin);
  const core = new SyncCore(cfg);
  const instance = new McInstance(cfg, store);
  const app = buildApp(core, { store, instance, cfg });
  return { app, tmp };
}

test("GET /api/agent/install?os=windows 返回写 PreLaunchCommand 的安装脚本", async () => {
  const { app } = makeApp();
  const res = await app.inject({ method: "GET", url: "/api/agent/install?os=windows" });
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes("PreLaunchCommand"));
  assert.ok(/https?:\/\//.test(res.body), "要带上服务端地址");
  assert.ok(res.body.includes("agent/latest.jar"), "要从服务端下载 jar");
});

test("GET /api/agent/prelaunch?os=windows 返回带 --upload-pending 的包装器", async () => {
  const { app } = makeApp();
  const res = await app.inject({ method: "GET", url: "/api/agent/prelaunch?os=windows" });
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes("--upload-pending"));
  assert.ok(res.body.includes("exit /b 0"), "缺 jar 时绝不能拦住启动");
});
