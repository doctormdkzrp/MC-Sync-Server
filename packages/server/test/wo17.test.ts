import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkTmp } from "./tmp.js";
import { setupCmd, setupPs1 } from "../src/agentSetup.js";
import { readIniValue } from "../src/admin/agentSetup.js";

const IS_WIN = process.platform === "win32";

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 造一个最小的 zip 当 jar，里面只有带 Implementation-Version 的 MANIFEST.MF。 */
function makeJar(version: string): Buffer {
  const name = Buffer.from("META-INF/MANIFEST.MF", "ascii");
  const data = Buffer.from(
    `Manifest-Version: 1.0\r\nImplementation-Version: ${version}\r\n`,
    "ascii"
  );
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const cdOffset = local.length + name.length + data.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + name.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([local, name, data, central, name, eocd]);
}

async function startStub() {
  const jar = makeJar("0.6.2");
  const sha = createHash("sha256").update(jar).digest("hex");
  const ps1 = Buffer.from(setupPs1(), "utf8");
  const server = http.createServer((req, res) => {
    if (req.url === "/api/agent/setup.ps1" || req.url === "/agent/setup.ps1") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(ps1);
      return;
    }
    if (req.url === "/agent/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: "0.6.2", sha256: sha, size: jar.length }));
      return;
    }
    if (req.url === "/agent/latest.jar") {
      res.writeHead(200, { "content-type": "application/java-archive" });
      res.end(jar);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

type Fixture = ReturnType<typeof makeFixture>;

function makeFixture() {
  const tmp = mkTmp("mc-sync-wo17-");
  const appdata = path.join(tmp, "appdata");
  const localappdata = path.join(tmp, "localappdata");
  const userprofile = path.join(tmp, "userprofile");
  const instances = path.join(appdata, "PrismLauncher", "instances");
  const inst = path.join(instances, "GTNH");
  const game = path.join(inst, ".minecraft");
  const agent = path.join(game, ".mcsync");
  fs.mkdirSync(agent, { recursive: true });
  fs.mkdirSync(path.join(appdata, "PrismLauncher"), { recursive: true });
  fs.writeFileSync(
    path.join(appdata, "PrismLauncher", "prismlauncher.cfg"),
    `[General]\nInstanceDir=${instances}\n`,
    "utf8"
  );
  const cfgPath = path.join(inst, "instance.cfg");
  fs.writeFileSync(
    cfgPath,
    [
      "[General]",
      "InstanceType=OneSix",
      "name=GTNH",
      "JvmArgs=-Xmx6G -XX:+UseG1GC",
      "OverrideJavaArgs=true",
      "[UI]",
      "LaunchMaximized=false",
      "",
    ].join("\n"),
    "utf8"
  );
  const agentCfg = JSON.stringify(
    {
      serverUrl: "http://old",
      instancePath: game,
      keepGlobs: ["mods/keep.jar.disabled"],
      ignoreGlobs: ["**/*.tmp"],
      defaultProfile: "custom",
      accounts: ["alice"],
    },
    null,
    2
  );
  const agentCfgPath = path.join(agent, "agent-config.json");
  fs.writeFileSync(agentCfgPath, agentCfg, "utf8");
  const ps1Path = path.join(tmp, "setup.ps1");
  fs.writeFileSync(ps1Path, setupPs1(), "utf8");
  const env = {
    ...process.env,
    APPDATA: appdata,
    LOCALAPPDATA: localappdata,
    USERPROFILE: userprofile,
  };
  return {
    tmp,
    appdata,
    localappdata,
    userprofile,
    instances,
    inst,
    game,
    agent,
    cfgPath,
    agentCfg,
    agentCfgPath,
    ps1Path,
    env,
  };
}

function runPs1(fx: Fixture, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-Sta", "-ExecutionPolicy", "Bypass", "-File", fx.ps1Path, ...args],
      { env: fx.env, windowsHide: true }
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("PowerShell 超时"));
    }, 90000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`PowerShell 退出码 ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function runCmd(
  file: string,
  env: NodeJS.ProcessEnv,
  args: string[]
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("cmd.exe", ["/d", "/c", file, ...args], { env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("cmd 超时"));
    }, 90000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`cmd 退出码 ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function readLnkTargets(lnks: string[]): string[] {
  const quoted = lnks.map((p) => `'${p.replace(/'/g, "''")}'`).join(",");
  const script = `$sh = New-Object -ComObject WScript.Shell; foreach ($p in @(${quoted})) { $sh.CreateShortcut($p).TargetPath }`;
  const r = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
    { encoding: "utf8", timeout: 30000, windowsHide: true }
  );
  assert.equal(r.status, 0, `读取快捷方式失败：${r.stderr}`);
  return r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function generalLines(cfg: string): string[] {
  const lines = cfg.split(/\r?\n/);
  const start = lines.indexOf("[General]");
  assert.ok(start >= 0, "必须有 [General] 段");
  const end = lines.findIndex((l, i) => i > start && /^\[.*\]$/.test(l.trim()));
  return lines.slice(start + 1, end < 0 ? lines.length : end);
}

// --- 纯文本检查 --------------------------------------------------------------

test("WO-17：setup.cmd 只有 ASCII；setup.ps1 带 BOM 且是持久入口主体", () => {
  const cmd = setupCmd({ serverUrl: "http://192.168.50.42:38080/", submitToken: "tok-123" });
  assert.ok(!/[^\x00-\x7f]/.test(cmd), "cmd 必须只有 ASCII 字符");
  assert.match(cmd, /^@echo off/);
  assert.ok(cmd.includes("http://192.168.50.42:38080"), "要去掉末尾斜杠后内嵌地址");
  assert.ok(cmd.includes("tok-123"));
  assert.ok(cmd.includes("%LOCALAPPDATA%"));
  assert.ok(cmd.includes("mcsync-setup.cmd"));
  assert.ok(cmd.includes("mcsync-setup.ps1"));
  assert.ok(cmd.includes("/api/agent/setup.ps1"));

  const ps1 = setupPs1();
  assert.equal(ps1.charCodeAt(0), 0xfeff, "ps1 要带 BOM");
  assert.ok(ps1.includes("System.Windows.Forms"), "要有 WinForms 主界面");
  assert.ok(ps1.includes("OverrideCommands"));
  assert.ok(ps1.includes("PostExitCommand"));
  assert.ok(ps1.includes("mcsync-disabled.json"));
  assert.ok(ps1.includes("当前没有停用记录"));
});

// --- 真实 PowerShell 假夹具 --------------------------------------------------

test("WO-17：安装写两个包装器与三条接线，保留其它行和已有配置", { skip: !IS_WIN }, async () => {
  const stub = await startStub();
  try {
    const fx = makeFixture();
    await runPs1(fx, [
      "-Server",
      stub.url,
      "-Token",
      "tok",
      "-Action",
      "install",
      "-Instance",
      "GTNH",
      "-NoShortcuts",
    ]);
    const text = fs.readFileSync(fx.cfgPath, "utf8");
    const lines = text.split(/\r?\n/);
    const general = lines.indexOf("[General]");
    const ui = lines.indexOf("[UI]");
    assert.ok(general >= 0 && ui > general);
    const gen = generalLines(text);
    const preLine = gen.find((l) => l.startsWith("PreLaunchCommand="));
    const postLine = gen.find((l) => l.startsWith("PostExitCommand="));
    const expectedDir = fx.agent.replace(/\\/g, "/");
    assert.equal(preLine, `PreLaunchCommand=cmd /c "${expectedDir}/mcsync-prelaunch.cmd"`);
    assert.equal(postLine, `PostExitCommand=cmd /c "${expectedDir}/mcsync-postexit.cmd"`);
    assert.equal(readIniValue(text, "OverrideCommands"), "true");
    assert.equal(readIniValue(text, "JvmArgs"), "-Xmx6G -XX:+UseG1GC");
    assert.equal(readIniValue(text, "OverrideJavaArgs"), "true");
    assert.equal(readIniValue(text, "name"), "GTNH");
    assert.equal(readIniValue(text, "LaunchMaximized", "UI"), "false");
    assert.ok(!preLine!.includes("\\"), "命令里的路径必须正斜杠");

    assert.ok(fs.existsSync(path.join(fx.agent, "mcsync-prelaunch.cmd")));
    const pre = fs.readFileSync(path.join(fx.agent, "mcsync-prelaunch.cmd"), "utf8");
    assert.ok(pre.includes("--upload-pending"));
    assert.ok(fs.existsSync(path.join(fx.agent, "mcsync-postexit.cmd")));
    const post = fs.readFileSync(path.join(fx.agent, "mcsync-postexit.cmd"), "utf8");
    assert.ok(post.includes("--upload-only"));
    assert.ok(fs.existsSync(path.join(fx.game, "gtnh-sync-agent.jar")), "jar 要放在游戏目录（包装器用 %~dp0..\\ 找它）");
    assert.ok(!fs.existsSync(path.join(fx.agent, "gtnh-sync-agent.jar")), "jar 不应放进 .mcsync");
    assert.equal(fs.readFileSync(fx.agentCfgPath, "utf8"), fx.agentCfg, "已有 agent-config.json 不得覆盖");

    const baks = fs.readdirSync(fx.inst).filter((n) => n.startsWith("instance.cfg.bak-mcsync-"));
    assert.equal(baks.length, 1, "安装应写一份备份");
    assert.equal(baks.length, 1);
  } finally {
    await stub.close();
  }
});

test("WO-17：重复安装不产生重复行、不覆盖第一个 .bak", { skip: !IS_WIN }, async () => {
  const stub = await startStub();
  try {
    const fx = makeFixture();
    const args = [
      "-Server",
      stub.url,
      "-Token",
      "tok",
      "-Action",
      "install",
      "-Instance",
      "GTNH",
      "-NoShortcuts",
    ];
    await runPs1(fx, args);
    const first = fs.readFileSync(fx.cfgPath, "utf8");
    const firstBaks = fs.readdirSync(fx.inst).filter((n) => n.startsWith("instance.cfg.bak-mcsync-"));
    await runPs1(fx, args);
    const second = fs.readFileSync(fx.cfgPath, "utf8");
    assert.equal(second, first, "重复安装改动了内容");
    assert.equal((second.match(/^PreLaunchCommand=/gm) ?? []).length, 1);
    assert.equal((second.match(/^PostExitCommand=/gm) ?? []).length, 1);
    assert.equal((second.match(/^OverrideCommands=/gm) ?? []).length, 1);
    const secondBaks = fs.readdirSync(fx.inst).filter((n) => n.startsWith("instance.cfg.bak-mcsync-"));
    assert.deepEqual(secondBaks, firstBaks, "重复安装不应产生新备份");
    assert.equal(fs.readFileSync(fx.agentCfgPath, "utf8"), fx.agentCfg);
  } finally {
    await stub.close();
  }
});

test("WO-17：临时停用只摘两条命令并写标记；恢复逐字写回并删标记", { skip: !IS_WIN }, async () => {
  const stub = await startStub();
  try {
    const fx = makeFixture();
    await runPs1(fx, [
      "-Server",
      stub.url,
      "-Token",
      "tok",
      "-Action",
      "install",
      "-Instance",
      "GTNH",
      "-NoShortcuts",
    ]);
    const installed = fs.readFileSync(fx.cfgPath, "utf8");
    const installedGen = generalLines(installed);
    const preLine = installedGen.find((l) => l.startsWith("PreLaunchCommand="))!;
    const postLine = installedGen.find((l) => l.startsWith("PostExitCommand="))!;
    const jarBefore = fs.statSync(path.join(fx.game, "gtnh-sync-agent.jar")).mtimeMs;
    const cfgBefore = fs.readFileSync(fx.agentCfgPath, "utf8");

    await runPs1(fx, [
      "-Server",
      stub.url,
      "-Token",
      "tok",
      "-Action",
      "disable",
      "-Instance",
      "GTNH",
      "-NoShortcuts",
    ]);
    const disabled = fs.readFileSync(fx.cfgPath, "utf8");
    const disGen = generalLines(disabled);
    assert.ok(!disGen.some((l) => l.startsWith("PreLaunchCommand=")), "PreLaunchCommand 应消失");
    assert.ok(!disGen.some((l) => l.startsWith("PostExitCommand=")), "PostExitCommand 应消失");
    assert.equal(readIniValue(disabled, "OverrideCommands"), "true", "OverrideCommands 保留");
    assert.equal(readIniValue(disabled, "JvmArgs"), "-Xmx6G -XX:+UseG1GC");
    assert.equal(readIniValue(disabled, "LaunchMaximized", "UI"), "false");
    assert.equal(fs.statSync(path.join(fx.game, "gtnh-sync-agent.jar")).mtimeMs, jarBefore, "jar 不动");
    assert.equal(fs.readFileSync(fx.agentCfgPath, "utf8"), cfgBefore, "配置不动");

    const markerPath = path.join(fx.agent, "mcsync-disabled.json");
    assert.ok(fs.existsSync(markerPath), "要写停用标记");
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    assert.ok(marker.disabledAt);
    assert.equal(marker.instanceCfg, fx.cfgPath);
    assert.ok(String(marker.backup).includes("bak-mcsync-disable-"));
    assert.ok(String(marker.backup).length > 0 && fs.existsSync(marker.backup));
    assert.equal(marker.preLaunchCommand, preLine);
    assert.equal(marker.postExitCommand, postLine);
    assert.equal(
      fs.readdirSync(fx.inst).filter((n) => n.startsWith("instance.cfg.bak-mcsync-disable-")).length,
      1
    );

    // 再点一次停用不应把标记里的原命令覆盖成空值
    const markerBefore = fs.readFileSync(markerPath, "utf8");
    await runPs1(fx, [
      "-Server",
      stub.url,
      "-Token",
      "tok",
      "-Action",
      "disable",
      "-Instance",
      "GTNH",
      "-NoShortcuts",
    ]);
    assert.equal(fs.readFileSync(markerPath, "utf8"), markerBefore, "重复停用不能覆盖停用标记");
    assert.equal(
      fs.readdirSync(fx.inst).filter((n) => n.startsWith("instance.cfg.bak-mcsync-disable-")).length,
      1,
      "重复停用不应再写备份"
    );

    await runPs1(fx, [
      "-Server",
      stub.url,
      "-Token",
      "tok",
      "-Action",
      "restore",
      "-Instance",
      "GTNH",
      "-NoShortcuts",
    ]);
    const restored = fs.readFileSync(fx.cfgPath, "utf8");
    const restGen = generalLines(restored);
    assert.ok(restGen.includes(preLine), "PreLaunchCommand 要逐字写回");
    assert.ok(restGen.includes(postLine), "PostExitCommand 要逐字写回");
    assert.ok(!fs.existsSync(markerPath), "恢复后标记应删除");
    assert.equal(readIniValue(restored, "JvmArgs"), "-Xmx6G -XX:+UseG1GC");
    assert.equal(readIniValue(restored, "OverrideCommands"), "true");
  } finally {
    await stub.close();
  }
});

test("WO-17：手工删掉两条命令后，安装/修复接线能重建且不覆盖配置", { skip: !IS_WIN }, async () => {
  const stub = await startStub();
  try {
    const fx = makeFixture();
    await runPs1(fx, [
      "-Server",
      stub.url,
      "-Token",
      "tok",
      "-Action",
      "install",
      "-Instance",
      "GTNH",
      "-NoShortcuts",
    ]);
    const manual = fs
      .readFileSync(fx.cfgPath, "utf8")
      .split(/\r?\n/)
      .filter((l) => !l.startsWith("PreLaunchCommand=") && !l.startsWith("PostExitCommand="))
      .join("\n");
    fs.writeFileSync(fx.cfgPath, manual, "utf8");
    await runPs1(fx, [
      "-Server",
      stub.url,
      "-Token",
      "tok",
      "-Action",
      "install",
      "-Instance",
      "GTNH",
      "-NoShortcuts",
    ]);
    const rebuilt = fs.readFileSync(fx.cfgPath, "utf8");
    const gen = generalLines(rebuilt);
    const expectedDir = fx.agent.replace(/\\/g, "/");
    assert.ok(gen.includes(`PreLaunchCommand=cmd /c "${expectedDir}/mcsync-prelaunch.cmd"`));
    assert.ok(gen.includes(`PostExitCommand=cmd /c "${expectedDir}/mcsync-postexit.cmd"`));
    assert.equal(fs.readFileSync(fx.agentCfgPath, "utf8"), fx.agentCfg, "不能覆盖已有配置");
  } finally {
    await stub.close();
  }
});

test("WO-17：旧布局 <实例>\\.mcsync\\agent-config.json 存在时沿用旧目录", { skip: !IS_WIN }, async () => {
  const stub = await startStub();
  try {
    const fx = makeFixture();
    const oldInst = path.join(fx.instances, "OldGTNH");
    const oldAgent = path.join(oldInst, ".mcsync");
    fs.mkdirSync(oldAgent, { recursive: true });
    fs.mkdirSync(path.join(oldInst, ".minecraft"), { recursive: true });
    fs.writeFileSync(
      path.join(oldInst, "instance.cfg"),
      "[General]\nJvmArgs=-Xmx2G\n[UI]\nLaunchMaximized=false\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(oldAgent, "agent-config.json"),
      JSON.stringify({ keepGlobs: ["mods/old.jar.disabled"] }),
      "utf8"
    );
    await runPs1(fx, [
      "-Server",
      stub.url,
      "-Token",
      "tok",
      "-Action",
      "install",
      "-Instance",
      "OldGTNH",
      "-NoShortcuts",
    ]);
    const text = fs.readFileSync(path.join(oldInst, "instance.cfg"), "utf8");
    const expectedDir = oldAgent.replace(/\\/g, "/");
    assert.ok(text.includes(`PreLaunchCommand=cmd /c "${expectedDir}/mcsync-prelaunch.cmd"`));
    assert.ok(fs.existsSync(path.join(oldAgent, "mcsync-prelaunch.cmd")));
    assert.ok(fs.existsSync(path.join(oldInst, "gtnh-sync-agent.jar")), "jar 在游戏目录（旧布局下是实例根）");
    assert.ok(!fs.existsSync(path.join(oldInst, ".minecraft", ".mcsync")), "不能在 .minecraft 下再建一份");
  } finally {
    await stub.close();
  }
});

test("WO-17：查看状态列出实例、jar 版本、接线与停用标记", { skip: !IS_WIN }, async () => {
  const stub = await startStub();
  try {
    const fx = makeFixture();
    const base = ["-Server", stub.url, "-Token", "tok", "-Instance", "GTNH", "-NoShortcuts"];
    await runPs1(fx, [...base, "-Action", "install"]);
    const st = await runPs1(fx, [...base, "-Action", "status"]);
    assert.ok(st.stdout.includes(fx.inst), "状态要显示实例路径");
    assert.ok(st.stdout.includes("jar: "), "状态要显示 jar");
    assert.ok(st.stdout.includes("0.6.2"), "状态要显示 jar 里的版本");
    assert.ok(st.stdout.includes("PreLaunchCommand: cmd /c"), "状态要显示预启动命令");
    assert.ok(st.stdout.includes("PostExitCommand: cmd /c"), "状态要显示退出后命令");
    assert.ok(st.stdout.includes("OverrideCommands: true"), "状态要显示 OverrideCommands");
    assert.ok(!st.stdout.includes("mcsync-disabled.json"), "未停用时不应显示标记");

    await runPs1(fx, [...base, "-Action", "disable"]);
    const sd = await runPs1(fx, [...base, "-Action", "status"]);
    assert.ok(sd.stdout.includes("OverrideCommands: true"));
    assert.ok(!sd.stdout.includes("PreLaunchCommand: cmd /c"), "停用后不应显示预启动命令");
    assert.ok(!sd.stdout.includes("PostExitCommand: cmd /c"), "停用后不应显示退出后命令");
    assert.ok(sd.stdout.includes("mcsync-disabled.json"), "状态要显示停用标记");
  } finally {
    await stub.close();
  }
});

test("WO-17：双击 cmd 会复制自身并建两个快捷方式；固定目录启动不重复复制，快捷方式不覆盖", { skip: !IS_WIN }, async () => {
  const stub = await startStub();
  try {
    const fx = makeFixture();
    const downloads = path.join(fx.tmp, "Downloads");
    fs.mkdirSync(downloads, { recursive: true });
    const cmdPath = path.join(downloads, "mcsync-setup.cmd");
    fs.writeFileSync(
      cmdPath,
      setupCmd({ serverUrl: stub.url, submitToken: "tok-123" }),
      "ascii"
    );
    await runCmd(cmdPath, fx.env, ["-Action", "status", "-Instance", "GTNH"]);

    const fixedCmd = path.join(fx.localappdata, "MCSync", "mcsync-setup.cmd");
    const fixedPs1 = path.join(fx.localappdata, "MCSync", "mcsync-setup.ps1");
    const desktopLnk = path.join(fx.userprofile, "Desktop", "MCSync 同步配置.lnk");
    const startLnk = path.join(
      fx.appdata,
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "MCSync 同步配置.lnk"
    );
    assert.ok(fs.existsSync(fixedCmd), "固定目录要有 mcsync-setup.cmd");
    assert.ok(fs.existsSync(fixedPs1), "固定目录要有 mcsync-setup.ps1");
    assert.ok(fs.existsSync(desktopLnk), "桌面快捷方式");
    assert.ok(fs.existsSync(startLnk), "开始菜单快捷方式");
    assert.equal(fs.readFileSync(fixedCmd, "utf8"), fs.readFileSync(cmdPath, "utf8"));
    const targets = readLnkTargets([desktopLnk, startLnk]);
    assert.equal(targets.length, 2);
    assert.equal(targets[0].toLowerCase(), fixedCmd.toLowerCase());
    assert.equal(targets[1].toLowerCase(), fixedCmd.toLowerCase());

    // 把快捷方式换成哨兵文件 + 给固定 cmd 加标记：再跑时都不应被覆盖
    fs.writeFileSync(desktopLnk, "KEEP-LNK", "utf8");
    fs.writeFileSync(startLnk, "KEEP-LNK2", "utf8");
    fs.appendFileSync(fixedCmd, "\r\nrem KEEP_FIXED\r\n", "ascii");
    const fixedBefore = fs.readFileSync(fixedCmd, "utf8");
    await runCmd(fixedCmd, fx.env, ["-Action", "status", "-Instance", "GTNH"]);
    assert.equal(fs.readFileSync(fixedCmd, "utf8"), fixedBefore, "从固定目录启动不应覆盖自身");
    assert.equal(fs.readFileSync(desktopLnk, "utf8"), "KEEP-LNK", "已存在的快捷方式不能覆盖");
    assert.equal(fs.readFileSync(startLnk, "utf8"), "KEEP-LNK2", "已存在的快捷方式不能覆盖");
  } finally {
    await stub.close();
  }
});
