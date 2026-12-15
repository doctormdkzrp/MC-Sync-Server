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
  postExitCommandLine,
  postExitWrapperCmd,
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

// --- WO-16：退出后只上传 -----------------------------------------------------

test("instance.cfg：PostExitCommand 与 PreLaunchCommand 同在 [General]，互不破坏", () => {
  const pre = prelaunchCommandLine("E:\\PrismLauncher\\instances\\GTNH");
  const exitLine = postExitCommandLine("E:\\PrismLauncher\\instances\\GTNH");
  assert.equal(exitLine, 'cmd /c "E:/PrismLauncher/instances/GTNH/.mcsync/mcsync-postexit.cmd"');
  assert.ok(!exitLine.includes("\\"), "必须正斜杠");
  let content = patchInstanceCfg(CFG, "PreLaunchCommand", pre).content;
  content = patchInstanceCfg(content, "PostExitCommand", exitLine).content;
  const pre2 = patchInstanceCfg(content, "PreLaunchCommand", pre);
  assert.equal(pre2.changed, false, "重复运行 PreLaunch 不改");
  const again = patchInstanceCfg(pre2.content, "PostExitCommand", exitLine);
  assert.equal(again.changed, false, "重复运行 PostExit 不改");
  const lines = again.content.split("\n");
  const general = lines.indexOf("[General]");
  const ui = lines.indexOf("[UI]");
  const preLine = lines.findIndex((l) => l.startsWith("PreLaunchCommand="));
  const postLine = lines.findIndex((l) => l.startsWith("PostExitCommand="));
  assert.ok(preLine > general && postLine > general && preLine < ui && postLine < ui);
  assert.equal(readIniValue(again.content, "PreLaunchCommand"), pre);
  assert.equal(readIniValue(again.content, "PostExitCommand"), exitLine);
  assert.equal(readIniValue(again.content, "JvmArgs"), "-Xmx6G -XX:+UseG1GC");
  assert.equal(again.content.split("\n").filter((l) => l.startsWith("PostExitCommand=")).length, 1, "不许重复行");
});

test("mcsync-postexit.cmd 模板：只上传、读 java-path.txt、透传 %*、带超时与退出码", () => {
  const body = postExitWrapperCmd({ serverUrl: "http://192.168.50.203:38080" });
  assert.ok(body.includes("sync --upload-only"), "必须只上传");
  assert.ok(!body.includes("--upload-pending"), "不能走启动前兜底模式");
  assert.ok(body.includes('--instance "%~dp0.."'), "--instance 是游戏目录");
  assert.ok(body.includes("java-path.txt"));
  assert.ok(body.includes("%*"), "透传参数");
  assert.ok(body.includes("--max-seconds 120"), "必须有超时");
  assert.ok(body.includes("exit /b %RC%"), "退出码透传");
  assert.ok(body.includes("exit /b 0"), "缺 jar/配置不拦");
  assert.ok(body.includes("mcsync-postexit"), "自说明");
});

test("Windows 一键安装脚本：写 PostExitCommand 与退出后包装器", () => {
  const body = windowsInstallScript({ serverUrl: "http://192.168.50.203:38080" });
  assert.ok(body.includes("PostExitCommand"));
  assert.ok(body.includes("mcsync-postexit.cmd"));
  assert.ok(body.includes("--upload-only"));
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
