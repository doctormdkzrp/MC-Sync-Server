/**
 * agent 接入器：生成「一键安装脚本」与 instance.cfg 的补丁。
 *
 * <p>WO-12 起主推「启动前命令」（Prism 实例设置里的 PreLaunchCommand），
 * 旧的 `-javaagent` 接法降级为可选模式（退出时上传仍要靠它）。
 *
 * <p>这里只做纯字符串处理：不碰文件系统，方便单测。
 * 真正写文件的是用户在自己机器上跑的那个 PowerShell 脚本。
 */

export interface AgentSetupCtx {
  /** 服务端地址，例如 http://192.168.50.203:38080 */
  serverUrl: string;
  /** agent jar 文件名 */
  jarName?: string;
  /** agent 配置文件文件名 */
  configName?: string;
  /** 打包名（写进注释，方便人肉分辨） */
  packName?: string;
}

export interface CfgPatch {
  /** 打完补丁的完整文本（换行风格沿用原文） */
  content: string;
  /** 内容是否真的变了 */
  changed: boolean;
  /** 写进 [General] 的那一整行 */
  line: string;
}

const PRELAUNCH_KEY = "PreLaunchCommand";
const JVM_ARGS_KEY = "JvmArgs";
const DEFAULT_SECTION = "General";

function norm(ctx: AgentSetupCtx) {
  return {
    serverUrl: (ctx.serverUrl || "http://127.0.0.1:38080").replace(/\/+$/, ""),
    jarName: ctx.jarName || "gtnh-sync-agent.jar",
    configName: ctx.configName || "agent-config.json",
    packName: ctx.packName || "",
  };
}

/** INI 里所有路径一律正斜杠：Prism 的解析器把反斜杠当转义，`E:\Prism` 会被吃成 `E:rism`。 */
export function toIniPath(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * 写进 instance.cfg 的那一行（不含 `Key=`）。
 *
 * Windows 走 cmd 包装器；Linux/macOS 走 sh 包装器（Prism 两端都用 instance.cfg）。
 */
export function prelaunchCommandLine(instanceDir: string, os = "windows"): string {
  const dir = toIniPath(instanceDir).replace(/\/+$/, "");
  if (os.toLowerCase() === "windows" || os.toLowerCase() === "win") {
    return `cmd /c "${dir}/.mcsync/mcsync-prelaunch.cmd"`;
  }
  return `sh "${dir}/.mcsync/mcsync-prelaunch.sh"`;
}

/** 旧接法：JVM 参数里的 -javaagent。 */
export function jvmAgentArg(jarPath: string, configPath: string): string {
  return `-javaagent:${toIniPath(jarPath)}=${toIniPath(configPath)}`;
}

/**
 * 写进 instance.cfg 的 PostExitCommand 一行（不含 `Key=`，WO-16）。
 *
 * <p>路径一律正斜杠（同 {@link toIniPath}）；游戏目录下 `.mcsync` 里的退出后包装器。</p>
 */
export function postExitCommandLine(instanceDir: string): string {
  const dir = toIniPath(instanceDir).replace(/\/+$/, "");
  return `cmd /c "${dir}/.mcsync/mcsync-postexit.cmd"`;
}

function splitEol(content: string): { lines: string[]; eol: string } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return { lines, eol };
}

function sectionRange(lines: string[], name: string): { start: number; end: number } | null {
  const header = `[${name}]`;
  const start = lines.findIndex((l) => l.trim() === header);
  if (start < 0) return null;
  let end = lines.length - 1;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\[.+\]$/.test(lines[i].trim())) {
      end = i - 1;
      break;
    }
  }
  return { start, end };
}

function keyOfLine(line: string): string {
  const m = /^\s*([^=]+?)\s*=/.exec(line);
  return m ? m[1] : "";
}

/** 读某个段里的键值（没有返回 null）。 */
export function readIniValue(content: string, key: string, section = DEFAULT_SECTION): string | null {
  const { lines } = splitEol(content);
  const range = sectionRange(lines, section);
  if (!range) return null;
  for (let i = range.start + 1; i <= range.end; i++) {
    const m = new RegExp(`^\\s*${key}\\s*=(.*)$`).exec(lines[i]);
    if (m) return m[1];
  }
  return null;
}

/**
 * 把 `Key=value` 放进指定段：
 * - 段存在且已有该键 → 原地替换；
 * - 段存在但没有该键 → 插在段头后面；
 * - 段不存在 → 在文件最前面新建该段。
 *
 * <p>绝不追加到文件末尾：Prism 的 instance.cfg 末尾通常是 [UI] 段，
 * 追加进去 Prism 不认（旧实现就栽在这）。</p>
 */
export function patchInstanceCfg(
  content: string,
  key: string,
  value: string,
  section = DEFAULT_SECTION
): CfgPatch {
  const { lines, eol } = splitEol(content);
  const want = `${key}=${value}`;
  const range = sectionRange(lines, section);

  if (!range) {
    const next = [`[${section}]`, want, ...lines];
    return { content: next.join(eol) + eol, changed: true, line: want };
  }

  for (let i = range.start + 1; i <= range.end; i++) {
    if (keyOfLine(lines[i]) === key) {
      if (lines[i] === want) return { content: content, changed: false, line: want };
      const next = [...lines];
      next[i] = want;
      return { content: next.join(eol) + eol, changed: true, line: want };
    }
  }

  const next = [...lines];
  next.splice(range.start + 1, 0, want);
  return { content: next.join(eol) + eol, changed: true, line: want };
}

/** instance.cfg 里是否已经有 PreLaunchCommand（不论值）。 */
export function hasPrelaunchCommand(content: string, section = DEFAULT_SECTION): boolean {
  const value = readIniValue(content, PRELAUNCH_KEY, section);
  return value !== null;
}

/** 把 -javaagent 追加进 JvmArgs（没有 JvmArgs 就新建一行）。 */
export function patchJvmArgs(content: string, arg: string): CfgPatch {
  const current = readIniValue(content, JVM_ARGS_KEY);
  if (current !== null && current.includes(arg)) {
    return { content, changed: false, line: `${JVM_ARGS_KEY}=${current}` };
  }
  const merged = `${(current ?? "").trim()} ${arg}`.trim();
  return patchInstanceCfg(content, JVM_ARGS_KEY, merged);
}

function crlf(text: string): string {
  return text.replace(/\r?\n/g, "\r\n");
}

const NEVER_FAIL_NOTE =
  "预启动脚本永远返回 0：同步失败、Java 缺失、网络不通都只是一行日志，不会拦住游戏启动。";

/**
 * 「启动前命令」模式的包装器（Windows）。
 *
 * <p>%~dp0 是 <实例>\.mcsync\，所以 jar 在上一级、配置在本目录、实例就是上一级。
 * 不用 start：必须同步执行，启动器要等它结束才拉游戏。</p>
 */
export function prelaunchWrapperCmd(ctx: AgentSetupCtx): string {
  const c = norm(ctx);
  return crlf(`@echo off
rem ============================================================
rem Minecraft 整合包同步 - 启动前包装器（Windows）
rem 由安装脚本放到 <实例>/.mcsync/，Prism 的「启动前命令」指向本文件
rem ${NEVER_FAIL_NOTE}
rem ============================================================
if not exist "%~dp0..\\${c.jarName}" (
  echo [mcsync] agent jar not found, skip sync: %~dp0..\\${c.jarName} 1>&2
  exit /b 0
)
java -jar "%~dp0..\\${c.jarName}" sync --upload-pending --config "%~dp0${c.configName}" --instance "%~dp0.." %*
exit /b %ERRORLEVEL%
`);
}

/**
 * 「退出后只上传」的包装器（Windows，WO-16）。
 *
 * <p>放在 `<游戏目录>/.mcsync/mcsync-postexit.cmd`：jar 在上一级（游戏目录），
 * 配置与 java-path.txt 在本目录。只上传、不下载、不删除、不合并；无论成败都不影响游戏。</p>
 */
export function postExitWrapperCmd(ctx: AgentSetupCtx): string {
  const c = norm(ctx);
  return crlf(`@echo off
rem ============================================================
rem Minecraft 整合包同步 - 退出后上传包装器（Windows）
rem 由安装脚本放到 <游戏目录>/.mcsync/，Prism 的 PostExitCommand 指向本文件（mcsync-postexit.cmd）
rem 只上传个人数据：不下载、不删除、不合并；失败不影响游戏。
rem ============================================================
setlocal enableextensions

set "AGENT_DIR=%~dp0"
set "AGENT_JAR=%AGENT_DIR%..\\${c.jarName}"
set "AGENT_CFG=%AGENT_DIR%${c.configName}"

rem 优先用 java-path.txt 里写死的 java（启动器自带的 JRE 通常不在 PATH 里）
set "JAVA_EXE=java"
if exist "%AGENT_DIR%java-path.txt" set /p JAVA_EXE=<"%AGENT_DIR%java-path.txt"
if /i "%JAVA_EXE%"=="java" (
  where java >nul 2>nul
  if errorlevel 1 (
    if defined JAVA_HOME if exist "%JAVA_HOME%\\bin\\java.exe" set "JAVA_EXE=%JAVA_HOME%\\bin\\java.exe"
  )
)

if not exist "%AGENT_JAR%" exit /b 0
if not exist "%AGENT_CFG%" exit /b 0

"%JAVA_EXE%" -jar "%AGENT_JAR%" sync --upload-only --no-gui --config "%AGENT_CFG%" --instance "%~dp0.." --max-seconds 120 %*
set "RC=%ERRORLEVEL%"
endlocal & exit /b %RC%
`);
}

/** 启动前命令模式的一键安装脚本（Windows PowerShell）。 */
export function windowsInstallScript(ctx: AgentSetupCtx): string {
  const c = norm(ctx);
  return `\ufeff<#
============================================================
Minecraft 整合包同步 - 一键安装脚本（Windows PowerShell，WO-12 起默认接法）
用法：把本文件存成 install-agent.ps1，右键「使用 PowerShell 运行」
     或在 PowerShell 里执行  .\\install-agent.ps1 -InstanceDir "E:\\PrismLauncher\\instances\\GTNH"
说明：把 jar、配置、包装器放好，并在 instance.cfg 的 [General] 段写 PreLaunchCommand。
     写前备份 instance.cfg，写完回读校验，失败自动还原。
============================================================
#>
param(
  [Parameter(Mandatory = \$true)][string]\$InstanceDir,
  [string]\$Token = "",
  [string]\$Profile = "default",
  [ValidateSet("prelaunch", "javaagent")][string]\$Mode = "prelaunch"
)

\$ErrorActionPreference = "Stop"
\$Server = "${c.serverUrl}"
\$JarName = "${c.jarName}"
\$ConfigName = "${c.configName}"

if (-not (Test-Path \$InstanceDir)) {
  Write-Host "实例目录不存在：\$InstanceDir" -ForegroundColor Red
  exit 2
}
\$InstanceDir = (Resolve-Path \$InstanceDir).Path
\$CfgPath = Join-Path \$InstanceDir "instance.cfg"
if (-not (Test-Path \$CfgPath)) {
  Write-Host "实例目录里没有 instance.cfg：\$InstanceDir" -ForegroundColor Red
  exit 2
}
if (-not \$Token) {
  \$Token = Read-Host "请输入服务端的提交令牌（submit token，可留空）"
}

\$AgentDir = Join-Path \$InstanceDir ".mcsync"
New-Item -ItemType Directory -Force -Path \$AgentDir | Out-Null

Write-Host "从 \$Server 下载 agent ..." -ForegroundColor Cyan
Invoke-WebRequest -Uri "\$Server/agent/latest.jar" -OutFile (Join-Path \$InstanceDir \$JarName) -UseBasicParsing
Write-Host "下载预启动包装器 ..." -ForegroundColor Cyan
Invoke-WebRequest -Uri "\$Server/api/agent/prelaunch?os=windows" -OutFile (Join-Path \$AgentDir "mcsync-prelaunch.cmd") -UseBasicParsing
Write-Host "写入退出后上传包装器 ..." -ForegroundColor Cyan
\$postExit = @'
${postExitWrapperCmd(ctx)}'@
[System.IO.File]::WriteAllText((Join-Path \$AgentDir "mcsync-postexit.cmd"), \$postExit, (New-Object System.Text.UTF8Encoding(\$false)))

\$cfg = [ordered]@{
  serverUrl       = \$Server
  instancePath    = \$InstanceDir
  submitToken     = \$Token
  defaultProfile  = \$Profile
  maxSeconds      = 300
  downloadThreads = 4
  stateFile       = "state.json"
  logFile         = "agent.log"
  ignoreGlobs     = @("**/*.disabled", "**/*.part", "**/*.tmp", "**/*.log")
  keepGlobs       = @("mods/*.jar.disabled")
}
\$json = \$cfg | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText((Join-Path \$AgentDir \$ConfigName), \$json, (New-Object System.Text.UTF8Encoding(\$false)))

# ---- 改 instance.cfg：只动 [General] 段里的一个键 ----
\$raw = [System.IO.File]::ReadAllText(\$CfgPath)
\$eol = if (\$raw.Contains("\`r\`n")) { "\`r\`n" } else { "\`n" }
\$lines = [System.Collections.Generic.List[string]]::new()
foreach (\$l in (\$raw -split "\`r?\`n")) { \$lines.Add(\$l) }
if (\$lines.Count -gt 0 -and \$lines[\$lines.Count - 1] -eq "") { \$lines.RemoveAt(\$lines.Count - 1) }

function Get-SectionRange(\$ls, [string]\$name) {
  \$h = "[\$name]"
  \$s = -1
  for (\$i = 0; \$i -lt \$ls.Count; \$i++) { if (\$ls[\$i].Trim() -eq \$h) { \$s = \$i; break } }
  if (\$s -lt 0) { return \$null }
  \$e = \$ls.Count - 1
  for (\$i = \$s + 1; \$i -lt \$ls.Count; \$i++) { if (\$ls[\$i].Trim() -match '^\\[.+\\]\$') { \$e = \$i - 1; break } }
  return @{ Start = \$s; End = \$e }
}

if (\$Mode -eq "javaagent") {
  \$arg = "-javaagent:{0}={1}" -f \$JarName, (Join-Path \$AgentDir \$ConfigName).Replace("\\", "/")
  \$range = Get-SectionRange \$lines "General"
  if (\$null -eq \$range) {
    \$lines.Insert(0, "[General]")
    \$lines.Insert(1, "JvmArgs=\$arg")
  } else {
    \$done = \$false
    for (\$i = \$range.Start + 1; \$i -le \$range.End; \$i++) {
      if (\$lines[\$i] -match '^\\s*JvmArgs\\s*=(.*)\$') {
        if (\$lines[\$i] -notlike "*\$arg*") { \$lines[\$i] = (\$lines[\$i].TrimEnd() + " " + \$arg) }
        \$done = \$true
      }
    }
    if (-not \$done) { \$lines.Insert(\$range.Start + 1, "JvmArgs=\$arg") }
  }
  Write-Host "已写入 JvmArgs 的 -javaagent（旧接法）" -ForegroundColor Green
} else {
  \$posix = \$InstanceDir.Replace("\\", "/")
  \$want = 'cmd /c "' + \$posix + '/.mcsync/mcsync-prelaunch.cmd"'
  \$wantExit = 'cmd /c "' + \$posix + '/.mcsync/mcsync-postexit.cmd"'
  \$range = Get-SectionRange \$lines "General"
  if (\$null -eq \$range) {
    \$lines.Insert(0, "[General]")
    \$lines.Insert(1, "PreLaunchCommand=\$want")
    \$lines.Insert(2, "PostExitCommand=\$wantExit")
  } else {
    \$found = \$false
    for (\$i = \$range.Start + 1; \$i -le \$range.End; \$i++) {
      if (\$lines[\$i] -match '^\\s*PreLaunchCommand\\s*=') { \$lines[\$i] = "PreLaunchCommand=\$want"; \$found = \$true }
    }
    if (-not \$found) { \$lines.Insert(\$range.Start + 1, "PreLaunchCommand=\$want") }
    \$foundExit = \$false
    for (\$i = \$range.Start + 1; \$i -le \$range.End; \$i++) {
      if (\$lines[\$i] -match '^\\s*PostExitCommand\\s*=') { \$lines[\$i] = "PostExitCommand=\$wantExit"; \$foundExit = \$true }
    }
    if (-not \$foundExit) { \$lines.Insert(\$range.Start + 1, "PostExitCommand=\$wantExit") }
  }
  Write-Host "已写入 PreLaunchCommand 与 PostExitCommand" -ForegroundColor Green
}

\$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
\$backup = "\$CfgPath.bak-mcsync-\$stamp"
Copy-Item -LiteralPath \$CfgPath -Destination \$backup -Force
[System.IO.File]::WriteAllText(\$CfgPath, ((\$lines -join \$eol) + \$eol), (New-Object System.Text.UTF8Encoding(\$false)))

# ---- 回读校验：目标行在 [General] 里，且原来的 JvmArgs 没被弄坏 ----
\$after = [System.IO.File]::ReadAllText(\$CfgPath)
\$afterLines = \$after -split "\`r?\`n"
\$afterRange = Get-SectionRange ([System.Collections.Generic.List[string]]::new([string[]]\$afterLines)) "General"
\$ok = \$false
if (\$null -ne \$afterRange) {
  for (\$i = \$afterRange.Start + 1; \$i -le \$afterRange.End; \$i++) {
    if (\$Mode -eq "javaagent") { if (\$afterLines[\$i] -match '^\\s*JvmArgs\\s*=.*-javaagent:') { \$ok = \$true } }
    else { if (\$afterLines[\$i] -match '^\\s*PreLaunchCommand\\s*=' -and \$afterLines[\$i] -match '^\\s*PostExitCommand\\s*=') { \$ok = \$true } }
    if (\$Mode -ne "javaagent" -and \$afterLines[\$i] -match '^\\s*PreLaunchCommand\\s*=') { \$hasPre = \$true }
    if (\$Mode -ne "javaagent" -and \$afterLines[\$i] -match '^\\s*PostExitCommand\\s*=') { \$hasPost = \$true }
  }
}
if (\$Mode -ne "javaagent") { \$ok = (\$hasPre -eq \$true -and \$hasPost -eq \$true) }
if (-not \$ok) {
  Copy-Item -LiteralPath \$backup -Destination \$CfgPath -Force
  Write-Host "回读校验失败，已还原备份：\$backup" -ForegroundColor Red
  exit 3
}

Write-Host ""
Write-Host "装好了：" -ForegroundColor Green
Write-Host "  agent    $(Join-Path \$InstanceDir \$JarName)"
Write-Host "  配置     $(Join-Path \$AgentDir \$ConfigName)"
Write-Host "  包装器   $(Join-Path \$AgentDir 'mcsync-prelaunch.cmd') / mcsync-postexit.cmd"
Write-Host "  备份     \$backup"
Write-Host "Prism 里点「启动」就会先同步再进游戏（$Mode 模式）。" -ForegroundColor Green
exit 0
`;
}

/** 启动前命令模式的一键安装脚本（Linux / macOS）。 */
export function posixInstallScript(ctx: AgentSetupCtx): string {
  const c = norm(ctx);
  return `#!/bin/sh
# ============================================================
# Minecraft 整合包同步 - 一键安装脚本（Linux / macOS，WO-12 起默认接法）
# 用法：sh install-agent.sh /path/to/instance [submit-token]
# 说明：放好 jar、配置和启动前包装器，并打印要写进 instance.cfg 的那一行。
# ============================================================
set -eu

SERVER="${c.serverUrl}"
JAR_NAME="${c.jarName}"
CONFIG_NAME="${c.configName}"
INSTANCE_DIR="\${1:-}"
TOKEN="\${2:-}"

if [ -z "$INSTANCE_DIR" ]; then
  echo "用法：sh install-agent.sh <整合包实例目录> [submit token]" >&2
  exit 2
fi
if [ ! -d "$INSTANCE_DIR" ]; then
  echo "实例目录不存在：$INSTANCE_DIR" >&2
  exit 2
fi
if [ ! -f "$INSTANCE_DIR/instance.cfg" ]; then
  echo "实例目录里没有 instance.cfg：$INSTANCE_DIR" >&2
  exit 2
fi
if [ -z "$TOKEN" ]; then
  printf '请输入服务端的提交令牌（管理台「Agent 包」页可见，可留空）: '
  read -r TOKEN || true
fi
if ! command -v java >/dev/null 2>&1; then
  echo "没有找到 java，请先装 JRE 17+" >&2
  exit 2
fi

AGENT_DIR="$INSTANCE_DIR/.mcsync"
mkdir -p "$AGENT_DIR"

echo "从 $SERVER 下载 agent ..."
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "$SERVER/agent/latest.jar" -o "$INSTANCE_DIR/$JAR_NAME"
  curl -fsSL "$SERVER/api/agent/prelaunch?os=linux" -o "$AGENT_DIR/mcsync-prelaunch.sh"
else
  wget -q "$SERVER/agent/latest.jar" -O "$INSTANCE_DIR/$JAR_NAME"
  wget -q "$SERVER/api/agent/prelaunch?os=linux" -O "$AGENT_DIR/mcsync-prelaunch.sh"
fi
chmod +x "$AGENT_DIR/mcsync-prelaunch.sh"

cat >"$AGENT_DIR/$CONFIG_NAME" <<EOF
{
  "serverUrl": "$SERVER",
  "instancePath": "$INSTANCE_DIR",
  "submitToken": "$TOKEN",
  "defaultProfile": "default",
  "maxSeconds": 300,
  "downloadThreads": 4,
  "stateFile": "state.json",
  "logFile": "agent.log",
  "ignoreGlobs": ["**/*.disabled", "**/*.part", "**/*.tmp", "**/*.log"],
  "keepGlobs": ["mods/*.jar.disabled"]
}
EOF

PRELAUNCH_LINE="sh \\"$INSTANCE_DIR/.mcsync/mcsync-prelaunch.sh\\""
echo ""
echo "装好了：jar=$INSTANCE_DIR/$JAR_NAME 配置=$AGENT_DIR/$CONFIG_NAME"
echo "在 $INSTANCE_DIR/instance.cfg 的 [General] 段的 [UI] 之前加一行："
printf '  PreLaunchCommand=%s\\n' "$PRELAUNCH_LINE"
echo ""
echo "或者用旧接法：在 JvmArgs 里加 -javaagent:$INSTANCE_DIR/$JAR_NAME=$AGENT_DIR/$CONFIG_NAME"
`;
}
