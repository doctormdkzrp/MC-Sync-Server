/**
 * 脚本模板：预启动包装脚本 / 一键安装脚本 / 系统服务。
 *
 * 这里只做字符串拼装，不碰文件系统 —— 生成逻辑在 routes.ts，测试可以纯函数级验证。
 * 所有脚本遵守一条铁律：**预启动脚本永远 exit 0**，同步失败绝不许拦住游戏启动。
 */

export interface ScriptCtx {
  /** 服务端地址，例如 http://192.168.50.203:38080 */
  serverUrl: string;
  /** agent jar 文件名 */
  jarName?: string;
  /** agent 配置文件文件名 */
  configName?: string;
  /** 日志文件名前缀 */
  logName?: string;
  /** 打包名（写进注释，方便人肉分辨） */
  packName?: string;
}

function norm(ctx: ScriptCtx) {
  return {
    serverUrl: (ctx.serverUrl || "http://127.0.0.1:38080").replace(/\/+$/, ""),
    jarName: ctx.jarName || "gtnh-sync-agent.jar",
    configName: ctx.configName || "agent-config.json",
    logName: ctx.logName || "agent",
    packName: ctx.packName || "",
  };
}

const NEVER_FAIL_NOTE =
  "本脚本永远返回 0：同步失败、Java 缺失、网络不通都只是一行日志，不会拦住游戏启动。";

/**
 * Windows 批处理必须是 CRLF。
 *
 * <p>cmd.exe 解析 LF-only 的 .cmd 会出错：`set "A=1"` 之后的行会被拼进上一行，
 * 表现是「'-config' is not recognized as an internal or external command」这种鬼话，
 * 而脚本照样 exit 0，于是同步静默不跑。这里统一把换行转成 CRLF。</p>
 */
function crlf(text: string): string {
  return text.replace(/\r?\n/g, "\r\n");
}

/**
 * 预启动包装脚本。Windows 返回 .cmd，Linux/macOS 返回 POSIX sh。
 * 放到 Prism/MultiMC 的「预启动命令」里即可（Windows 填 cmd 路径，Linux 填 sh 路径）。
 *
 * <p>这条接法是退路：它调用 agent 的 CLI `sync`，只对齐、不上交。
 * 需要退出游戏时把按键 / 地图 / 存档传回服务端时，得走 `-javaagent`，
 * 由 agent 挂在游戏 JVM 上注册 shutdown hook。两件事别混为一谈。</p>
 */
export function prelaunchScript(os: string, raw: ScriptCtx): string {
  const c = norm(raw);
  const kind = (os || "").toLowerCase();
  if (kind === "windows" || kind === "win" || kind === "cmd") {
    // 运行时提示一律用 ASCII：.cmd 是 UTF-8 存的，而 cmd.exe 在中文 Windows 上按 CP936
    // 读它，中文 echo 会变成乱码写进日志。注释里的中文不影响执行，保留。
    return crlf(`@echo off
rem ============================================================
rem Minecraft 整合包同步 - 预启动脚本（Windows）
rem 用法：Prism/MultiMC 实例设置 -> 自定义命令 -> 预启动命令，填本文件路径
rem ${NEVER_FAIL_NOTE}
rem 这个文件由服务端生成，别手改；要改去管理台重新下载。
rem ============================================================
setlocal enableextensions

set "AGENT_DIR=%~dp0"
set "AGENT_JAR=%AGENT_DIR%${c.jarName}"
set "AGENT_CFG=%AGENT_DIR%${c.configName}"
set "AGENT_LOG=%AGENT_DIR%${c.logName}-prelaunch.log"

rem 优先用 java-path.txt 里写死的 java（启动器自带的 JRE 通常不在 PATH 里）
set "JAVA_EXE=java"
if exist "%AGENT_DIR%java-path.txt" set /p JAVA_EXE=<"%AGENT_DIR%java-path.txt"
if /i "%JAVA_EXE%"=="java" (
  where java >nul 2>nul
  if errorlevel 1 (
    if defined JAVA_HOME if exist "%JAVA_HOME%\\bin\\java.exe" set "JAVA_EXE=%JAVA_HOME%\\bin\\java.exe"
  )
)

if not exist "%AGENT_JAR%" (
  echo [mc-sync] agent jar not found, skip sync: %AGENT_JAR%>>"%AGENT_LOG%"
  exit /b 0
)
if not exist "%AGENT_CFG%" (
  echo [mc-sync] agent config not found, skip sync: %AGENT_CFG%>>"%AGENT_LOG%"
  exit /b 0
)

echo [mc-sync] %DATE% %TIME% sync start>>"%AGENT_LOG%"
"%JAVA_EXE%" -jar "%AGENT_JAR%" sync --config "%AGENT_CFG%" --max-seconds 180>>"%AGENT_LOG%" 2>&1
if errorlevel 1 echo [mc-sync] sync returned non-zero, game start continues - see log above>>"%AGENT_LOG%"

endlocal
exit /b 0
`);
  }
  return `#!/bin/sh
# ============================================================
# Minecraft 整合包同步 —— 预启动脚本（Linux / macOS）
# 用法：Prism/MultiMC 实例设置 → 自定义命令 → 预启动命令，填本文件路径
# ${NEVER_FAIL_NOTE}
# ============================================================
AGENT_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd) || exit 0
AGENT_JAR="$AGENT_DIR/${c.jarName}"
AGENT_CFG="$AGENT_DIR/${c.configName}"
AGENT_LOG="$AGENT_DIR/${c.logName}-prelaunch.log"
SERVER="${c.serverUrl}"

if [ ! -f "$AGENT_JAR" ]; then
  echo "[mc-sync] 没有找到 $AGENT_JAR，跳过同步" >>"$AGENT_LOG" 2>&1
  exit 0
fi
if [ ! -f "$AGENT_CFG" ]; then
  echo "[mc-sync] 没有找到 $AGENT_CFG，跳过同步" >>"$AGENT_LOG" 2>&1
  exit 0
fi
if ! command -v java >/dev/null 2>&1; then
  echo "[mc-sync] 没有找到 java，跳过同步" >>"$AGENT_LOG" 2>&1
  exit 0
fi

echo "[mc-sync] $(date '+%Y-%m-%d %H:%M:%S') 开始同步" >>"$AGENT_LOG" 2>&1
java -jar "$AGENT_JAR" sync --config "$AGENT_CFG" --max-seconds 180 >>"$AGENT_LOG" 2>&1
rc=$?
[ "$rc" -ne 0 ] && echo "[mc-sync] 同步返回 $rc（不影响启动），详见 $AGENT_LOG" >>"$AGENT_LOG" 2>&1

exit 0
`;
}

/**
 * 一键安装脚本：下载 agent jar + 生成配置 + 放预启动脚本，全程问用户。
 * 与 prelaunch 不同，这里**可以失败退出**（安装失败就该让人看见）。
 *
 * <p>它只落预启动命令这一条接法，不改 instance.cfg、不加 `-javaagent`。
 * 要「退出时上交」，得按输出提示自己去 JVM 参数里加那一行。</p>
 */
export function installScript(os: string, raw: ScriptCtx): string {
  const c = norm(raw);
  const kind = (os || "").toLowerCase();
  if (kind === "windows" || kind === "win" || kind === "ps1") {
    // 开头的 \uFEFF 是有意的：PowerShell 5.1 读 .ps1 时，没有 BOM 就按系统 ANSI（中文机器上是
    // CP936）解码，脚本里的中文全变乱码，还会因为字符串引号错位直接语法报错。带 BOM 才认 UTF-8。
    return `\ufeff<#
============================================================
Minecraft 整合包同步 —— 一键安装脚本（Windows PowerShell）
用法：把本文件存成 install-agent.ps1，右键「使用 PowerShell 运行」
     或在 PowerShell 里执行  .\\install-agent.ps1 -InstanceDir "C:\\....minecraft"
============================================================
#>
param(
  [Parameter(Mandatory = $true)][string]$InstanceDir,
  [string]$Token = "",
  [string]$Profile = "default"
)

$ErrorActionPreference = "Stop"
$Server = "${c.serverUrl}"

if (-not (Test-Path $InstanceDir)) {
  Write-Host "实例目录不存在：$InstanceDir" -ForegroundColor Red
  Write-Host "请用 -InstanceDir 指定 .minecraft 目录（里面应该有 mods 文件夹）"
  exit 2
}
if (-not $Token) {
  $Token = Read-Host "请输入服务端的提交令牌（submit token）"
}

$AgentDir = Join-Path $InstanceDir ".mcsync"
New-Item -ItemType Directory -Force -Path $AgentDir | Out-Null

Write-Host "从 $Server 下载 agent ..." -ForegroundColor Cyan
Invoke-WebRequest -Uri "$Server/agent/latest.jar" -OutFile (Join-Path $AgentDir "${c.jarName}") -UseBasicParsing

# 把当前 java 记下来：启动器进程的 PATH 里常常没有 java，预启动脚本要靠这个文件找到它。
$JavaExe = (Get-Command java -ErrorAction SilentlyContinue).Source
if ($JavaExe) {
  Set-Content -Path (Join-Path $AgentDir "java-path.txt") -Value $JavaExe -Encoding ASCII
  Write-Host "记下 java 路径：$JavaExe" -ForegroundColor Green
} else {
  Write-Host "警告：PATH 里没有 java。预启动脚本会退回去找 JAVA_HOME，再不行就跳过同步。" -ForegroundColor Yellow
}

$cfg = [ordered]@{
  serverUrl       = $Server
  instancePath    = (Resolve-Path $InstanceDir).Path
  submitToken     = $Token
  defaultProfile  = $Profile
  maxSeconds      = 300
  downloadThreads = 4
  stateFile       = "state.json"
  logFile         = "agent.log"
  ignoreGlobs     = @("**/*.disabled", "**/*.part", "**/*.tmp", "**/*.log")
  keepGlobs       = @("mods/*.jar.disabled")
}
# 无 BOM 的 UTF-8：agent 自己会剥 BOM，但少一层麻烦。
$json = $cfg | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText((Join-Path $AgentDir "${c.configName}"), $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "配置已写入 $(Join-Path $AgentDir "${c.configName}")" -ForegroundColor Green

$prelaunch = Join-Path $AgentDir "prelaunch.cmd"
Invoke-WebRequest -Uri "$Server/api/agent/prelaunch?os=windows" -OutFile $prelaunch -UseBasicParsing
Write-Host "预启动脚本：$prelaunch" -ForegroundColor Green

Write-Host ""
Write-Host "先手动跑一次自检（可选但推荐）：" -ForegroundColor Yellow
$doctorCmd = 'java -jar "{0}" doctor --config "{1}"' -f (Join-Path $AgentDir "${c.jarName}"), (Join-Path $AgentDir "${c.configName}")
Write-Host "  $doctorCmd"
Write-Host ""
Write-Host "接入游戏有两种方式，选一种：" -ForegroundColor Yellow
Write-Host ""
Write-Host "  [推荐] -javaagent：启动前对齐 + 退出时上交（按键 / 地图 / 存档都会传回服务端）"
Write-Host "    启动器 -> 实例 -> 设置 -> Java -> JVM 参数，勾掉「使用全局参数」，加一行："
Write-Host ("    -javaagent:{0}={1}" -f (Join-Path $AgentDir "${c.jarName}"), (Join-Path $AgentDir "${c.configName}"))
Write-Host "    这条接法挂在游戏 JVM 上，生命周期跟着游戏进程走。"
Write-Host ""
Write-Host "  [退路] 预启动命令：只对齐，不上交（不会把按键 / 地图 / 存档传回服务端）"
Write-Host "    启动器 -> 实例 -> 设置 -> 自定义命令 -> 预启动命令"
Write-Host "    填：$prelaunch"
Write-Host ""
Write-Host "本脚本只装好了 jar、配置和预启动脚本，没有改动 JVM 参数。" -ForegroundColor Yellow
`;
  }
  return `#!/bin/sh
# ============================================================
# Minecraft 整合包同步 - 一键安装脚本（Linux / macOS）
# 用法：sh install-agent.sh /path/to/instance [submit-token]
# ============================================================
set -eu

SERVER="${c.serverUrl}"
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
if [ -z "$TOKEN" ]; then
  printf '请输入服务端的提交令牌（管理台「Agent 包」页可见）: '
  read -r TOKEN
fi
if ! command -v java >/dev/null 2>&1; then
  echo "没有找到 java，请先装 JRE 17+" >&2
  exit 2
fi

AGENT_DIR="$INSTANCE_DIR/.mcsync"
mkdir -p "$AGENT_DIR"

echo "从 $SERVER 下载 agent ..."
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "$SERVER/agent/latest.jar" -o "$AGENT_DIR/${c.jarName}"
else
  wget -q "$SERVER/agent/latest.jar" -O "$AGENT_DIR/${c.jarName}"
fi

cat >"$AGENT_DIR/${c.configName}" <<EOF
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
echo "配置已写入 $AGENT_DIR/${c.configName}"

echo "下载预启动脚本 ..."
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "$SERVER/api/agent/prelaunch?os=linux" -o "$AGENT_DIR/prelaunch.sh"
else
  wget -q "$SERVER/api/agent/prelaunch?os=linux" -O "$AGENT_DIR/prelaunch.sh"
fi
chmod +x "$AGENT_DIR/prelaunch.sh"

echo ""
echo "先手动跑一次自检（可选但推荐）："
printf '  java -jar "%s" doctor --config "%s"\\n' \\
  "$AGENT_DIR/${c.jarName}" "$AGENT_DIR/${c.configName}"
echo ""
echo "接入游戏有两种方式，选一种："
echo ""
echo "  [推荐] -javaagent：启动前对齐 + 退出时上交（按键 / 地图 / 存档都会传回服务端）"
echo "    启动器 -> 实例 -> 设置 -> Java -> JVM 参数，勾掉“使用全局参数”，加一行："
printf '    -javaagent:%s=%s\\n' \\
  "$AGENT_DIR/${c.jarName}" "$AGENT_DIR/${c.configName}"
echo "    这条接法挂在游戏 JVM 上，生命周期跟着游戏进程走。"
echo ""
echo "  [退路] 预启动命令：只对齐，不上交（不会把按键 / 地图 / 存档传回服务端）"
echo "    启动器 -> 实例 -> 设置 -> 自定义命令 -> 预启动命令"
echo "    填：$AGENT_DIR/prelaunch.sh"
echo ""
echo "本脚本只装好了 jar、配置和预启动脚本，没有改动 JVM 参数。"
`;
}

/** systemd 服务单元（裸机部署用）。镜像部署不需要。 */
export function systemdUnit(raw: { execPath?: string; configPath?: string; user?: string }): string {
  const exec = raw.execPath || "/opt/mc-sync/packages/server/dist/server.js";
  const cfg = raw.configPath || "/etc/mc-sync/config.json";
  const user = raw.user || "mc-sync";
  return `[Unit]
Description=mc-sync-server（Minecraft 整合包同步服务端）
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${user}
Group=${user}
Environment=NODE_ENV=production
ExecStart=/usr/bin/node ${exec} --config ${cfg}
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=/srv/mc-sync /var/lib/mc-sync

[Install]
WantedBy=multi-user.target
`;
}
