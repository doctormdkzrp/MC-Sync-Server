#requires -Version 5.1
<#
.SYNOPSIS
把 GTNH ServerSync 接进 Prism Launcher（默认走「启动前命令」）。

.DESCRIPTION
做四件事：
  1. 把 agent jar 放到 <实例>/gtnh-sync-agent.jar
  2. 写 <实例>/.mcsync/agent-config.json（已有配置时默认不覆盖，显式给 -ServerUrl 才重写）
  3. 把 mcsync-prelaunch.cmd 放到 <实例>/.mcsync/
  4. 在 <实例>/instance.cfg 的 [General] 段写入 PreLaunchCommand（正斜杠）

安全约束：
  - 写前把 instance.cfg 备份成 instance.cfg.bak-mcsync-<时间戳>；
  - 写完回读校验（[General] 段内有该行、原有行未丢、JvmArgs/OverrideJavaArgs 未变），
    校验不过就还原备份并以非 0 退出，绝不只打印一句「已更新」。

.PARAMETER Instance
实例目录（里面要有 instance.cfg 和 mods）。也可以只给实例名，脚本会去 prismlauncher.cfg
里找实例目录再拼。

.PARAMETER Mode
prelaunch（默认）：写启动前命令；javaagent（旧接法）：往 [General] 的 JvmArgs 里加 -javaagent。

.PARAMETER AgentJar
agent jar 路径。不给就找脚本同目录的 gtnh-sync-agent.jar；目标位置已有 jar 时也可以不给。

.PARAMETER ServerUrl
服务端地址。已有 agent-config.json 时只在显式传了它的情况下覆盖配置。

.PARAMETER Token
提交令牌（write profile 用）。可以留空，以后手工填进 agent-config.json。

.PARAMETER PrismCfg
prismlauncher.cfg 路径，默认 %APPDATA%\PrismLauncher\prismlauncher.cfg。

.EXAMPLE
.\install-prelaunch.ps1 -Instance "E:\PrismLauncher\instances\GTNH" -ServerUrl http://192.168.50.203:38080

.EXAMPLE
.\install-prelaunch.ps1 -Instance GTNH -Mode javaagent
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string]$Instance,

    [ValidateSet("prelaunch", "javaagent")]
    [string]$Mode = "prelaunch",

    [string]$AgentJar = "",
    [string]$ServerUrl = "",
    [string]$Token = "",
    [string]$Profile = "default",
    [string]$PrismCfg = ""
)

$ErrorActionPreference = "Stop"

$PRELAUNCH_KEY = "PreLaunchCommand"
$SECTION = "General"

function Stop-Install([string]$Message, [int]$Code = 2) {
    Write-Host "[mcsync] $Message" -ForegroundColor Red
    exit $Code
}

function Read-Text([string]$Path) {
    return [System.IO.File]::ReadAllText($Path)
}

function Write-TextNoBom([string]$Path, [string]$Text) {
    [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function Split-Ini([string]$Text) {
    $eol = "`n"
    if ($Text.Contains("`r`n")) { $eol = "`r`n" }
    $lines = [System.Collections.Generic.List[string]]::new()
    foreach ($l in ($Text -split "`r?`n")) { $lines.Add($l) }
    if ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -eq "") { $lines.RemoveAt($lines.Count - 1) }
    return @{ Lines = $lines; Eol = $eol }
}

function Find-Section($Lines, [string]$Name) {
    $start = -1
    for ($i = 0; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i].Trim() -eq "[$Name]") { $start = $i; break }
    }
    if ($start -lt 0) { return $null }
    $end = $Lines.Count - 1
    for ($i = $start + 1; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i].Trim() -match '^\[.+\]$') { $end = $i - 1; break }
    }
    return @{ Start = $start; End = $end }
}

# 把 Key=Value 放进指定段：段存在就替换/插入，段不存在就整段建在文件最前面。
# 绝不追加到文件末尾 —— 末尾通常是 [UI] 段，放进去 Prism 不认。
function Set-IniValue($Lines, [string]$Section, [string]$Key, [string]$Value) {
    $want = "$Key=$Value"
    $sec = Find-Section -Lines $Lines -Name $Section
    if ($null -eq $sec) {
        $out = [System.Collections.Generic.List[string]]::new()
        $out.Add("[$Section]")
        $out.Add($want)
        foreach ($l in $Lines) { $out.Add($l) }
        return @{ Lines = $out; Changed = $true; Added = $true }
    }
    $keyPattern = '^\s*' + [regex]::Escape($Key) + '\s*='
    for ($i = $sec.Start + 1; $i -le $sec.End; $i++) {
        if ($Lines[$i] -match $keyPattern) {
            if ($Lines[$i] -eq $want) { return @{ Lines = $Lines; Changed = $false; Added = $false } }
            $copy = [System.Collections.Generic.List[string]]::new()
            foreach ($l in $Lines) { $copy.Add($l) }
            $copy[$i] = $want
            return @{ Lines = $copy; Changed = $true; Added = $false }
        }
    }
    $insert = [System.Collections.Generic.List[string]]::new()
    for ($i = 0; $i -le $sec.Start; $i++) { $insert.Add($Lines[$i]) }
    $insert.Add($want)
    for ($i = $sec.Start + 1; $i -lt $Lines.Count; $i++) { $insert.Add($Lines[$i]) }
    return @{ Lines = $insert; Changed = $true; Added = $true }
}

function Get-IniValue($Lines, [string]$Section, [string]$Key) {
    $sec = Find-Section -Lines $Lines -Name $Section
    if ($null -eq $sec) { return $null }
    $keyPattern = '^\s*' + [regex]::Escape($Key) + '\s*=(.*)$'
    for ($i = $sec.Start + 1; $i -le $sec.End; $i++) {
        $m = [regex]::Match($Lines[$i], $keyPattern)
        if ($m.Success) { return $m.Groups[1].Value }
    }
    return $null
}

# 回读校验：返回 $null 表示通过，否则返回一句失败原因。
function Test-PatchedCfg($Before, $After, [string]$Section, [string]$Key, [string]$Value) {
    $sec = Find-Section -Lines $After -Name $Section
    if ($null -eq $sec) { return "缺少 [$Section] 段" }

    $found = $false
    for ($i = $sec.Start + 1; $i -le $sec.End; $i++) {
        if ($After[$i].Trim() -eq "$Key=$Value") { $found = $true }
    }
    if (-not $found) { return "[$Section] 段内没有 $Key=$Value" }

    # 除 Key 这一行外，原有行必须一条不少（按多重集比对，空行也算）
    $keyPattern = '^\s*' + [regex]::Escape($Key) + '\s*='
    $remaining = @{}
    foreach ($l in $After) {
        if (-not $remaining.ContainsKey($l)) { $remaining[$l] = 0 }
        $remaining[$l] = $remaining[$l] + 1
    }
    foreach ($l in $Before) {
        if ($l -match $keyPattern) { continue }
        if (-not $remaining.ContainsKey($l) -or $remaining[$l] -le 0) {
            return "原有行丢失：$l"
        }
        $remaining[$l] = $remaining[$l] - 1
    }

    foreach ($guard in @("JvmArgs", "OverrideJavaArgs")) {
        $b = @($Before | Where-Object { $_ -match ('^\s*' + $guard + '\s*=') })
        $a = @($After | Where-Object { $_ -match ('^\s*' + $guard + '\s*=') })
        if (($b -join "`n") -ne ($a -join "`n")) { return "$guard 被改动了" }
    }
    return $null
}

function Resolve-InstanceDir([string]$Value, [string]$PrismCfgPath) {
    if (Test-Path -LiteralPath $Value -PathType Container) {
        return (Resolve-Path -LiteralPath $Value).Path
    }
    if ([string]::IsNullOrWhiteSpace($PrismCfgPath)) {
        $PrismCfgPath = Join-Path $env:APPDATA "PrismLauncher\prismlauncher.cfg"
    }
    if (Test-Path -LiteralPath $PrismCfgPath) {
        $cfg = Read-Text $PrismCfgPath
        $m = [regex]::Match($cfg, '(?m)^\s*Instances?Dir\s*=\s*(.+?)\s*$')
        if ($m.Success) {
            $base = $m.Groups[1].Value.Trim()
            $candidate = Join-Path $base $Value
            if (Test-Path -LiteralPath $candidate -PathType Container) {
                return (Resolve-Path -LiteralPath $candidate).Path
            }
        }
    }
    Stop-Install "实例目录不存在：$Value（也可以只给实例名，前提是 prismlauncher.cfg 里能查到实例目录）"
}

function To-PosixPath([string]$Path) {
    return $Path.Replace("\", "/")
}

function Get-BackupPath([string]$CfgPath) {
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $bak = "$CfgPath.bak-mcsync-$stamp"
    $n = 1
    while (Test-Path -LiteralPath $bak) {
        $bak = "$CfgPath.bak-mcsync-$stamp-$n"
        $n++
    }
    return $bak
}

function Install-JavaAgent($Lines, [string]$JarPath, [string]$ConfigPath) {
    $arg = "-javaagent:{0}={1}" -f (To-PosixPath $JarPath), (To-PosixPath $ConfigPath)
    $current = Get-IniValue -Lines $Lines -Section $SECTION -Key "JvmArgs"
    if ($null -eq $current) { $current = "" }
    if ($current.Contains($arg)) {
        Write-Host "[mcsync] JvmArgs 里已经有这条 -javaagent，未改动" -ForegroundColor Green
        return @{ Lines = $Lines; Changed = $false; Arg = $arg }
    }
    $merged = ($current.Trim() + " " + $arg).Trim()
    $r = Set-IniValue -Lines $Lines -Section $SECTION -Key "JvmArgs" -Value $merged
    return @{ Lines = $r.Lines; Changed = $r.Changed; Arg = $arg }
}

# ---------------- 主流程 ----------------

$instDir = Resolve-InstanceDir $Instance $PrismCfg
$cfgPath = Join-Path $instDir "instance.cfg"
if (-not (Test-Path -LiteralPath $cfgPath)) {
    Stop-Install "实例目录里没有 instance.cfg：$instDir"
}
$mcsyncDir = Join-Path $instDir ".mcsync"
New-Item -ItemType Directory -Force -Path $mcsyncDir | Out-Null

# 1. agent jar
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$jarTarget = Join-Path $instDir "gtnh-sync-agent.jar"
if (-not $AgentJar) {
    $sibling = Join-Path $scriptDir "gtnh-sync-agent.jar"
    if (Test-Path -LiteralPath $sibling) { $AgentJar = $sibling }
}
if ($AgentJar) {
    if (-not (Test-Path -LiteralPath $AgentJar)) { Stop-Install "agent jar 不存在：$AgentJar" }
    Copy-Item -LiteralPath $AgentJar -Destination $jarTarget -Force
    Write-Host "[mcsync] agent jar：$jarTarget" -ForegroundColor Green
} elseif (Test-Path -LiteralPath $jarTarget) {
    Write-Host "[mcsync] 沿用已有 agent jar：$jarTarget" -ForegroundColor Green
} else {
    Stop-Install "找不到 agent jar：用 -AgentJar 指定，或把 gtnh-sync-agent.jar 放在脚本旁边"
}

# 2. agent 配置：已有且没显式给 ServerUrl 就不动，避免覆盖玩家手改的配置
$configPath = Join-Path $mcsyncDir "agent-config.json"
$needConfig = -not (Test-Path -LiteralPath $configPath)
if ($ServerUrl) { $needConfig = $true }
if ($needConfig) {
    if (-not $ServerUrl) { Stop-Install "还没有 agent-config.json，需要 -ServerUrl 才能生成" }
    $cfg = [ordered]@{
        serverUrl       = $ServerUrl.TrimEnd("/")
        instancePath    = $instDir
        submitToken     = $Token
        defaultProfile  = $Profile
        maxSeconds      = 300
        downloadThreads = 4
        stateFile       = "state.json"
        logFile         = "agent.log"
        ignoreGlobs     = @("**/*.disabled", "**/*.part", "**/*.tmp", "**/*.log")
        keepGlobs       = @("mods/*.jar.disabled")
    }
    $json = $cfg | ConvertTo-Json -Depth 5
    Write-TextNoBom $configPath $json
    Write-Host "[mcsync] 配置：$configPath" -ForegroundColor Green
} else {
    Write-Host "[mcsync] 沿用已有配置：$configPath" -ForegroundColor Green
}

# 3. 包装器
$wrapperTarget = Join-Path $mcsyncDir "mcsync-prelaunch.cmd"
$wrapperSource = Join-Path $scriptDir "mcsync-prelaunch.cmd"
if (Test-Path -LiteralPath $wrapperSource) {
    Copy-Item -LiteralPath $wrapperSource -Destination $wrapperTarget -Force
} else {
    $wrapper = @'
@echo off
if not exist "%~dp0..\gtnh-sync-agent.jar" (
  echo [mcsync] agent jar not found, skip sync: %~dp0..\gtnh-sync-agent.jar 1>&2
  exit /b 0
)
java -jar "%~dp0..\gtnh-sync-agent.jar" sync --upload-pending --config "%~dp0agent-config.json" --instance "%~dp0.." %*
exit /b %ERRORLEVEL%
'@
    Write-TextNoBom $wrapperTarget ($wrapper -replace "`r?`n", "`r`n" + "`r`n")
}
Write-Host "[mcsync] 包装器：$wrapperTarget" -ForegroundColor Green

# 4. 改 instance.cfg
$split = Split-Ini (Read-Text $cfgPath)
$before = $split.Lines

if ($Mode -eq "javaagent") {
    $r = Install-JavaAgent -Lines $before -JarPath $jarTarget -ConfigPath $configPath
    $result = $r.Lines
    $changed = $r.Changed
    $describe = "JvmArgs 追加 $($r.Arg)"
} else {
    $commandLine = 'cmd /c "{0}/.mcsync/mcsync-prelaunch.cmd"' -f (To-PosixPath $instDir)
    $r = Set-IniValue -Lines $before -Section $SECTION -Key $PRELAUNCH_KEY -Value $commandLine
    $result = $r.Lines
    $changed = $r.Changed
    $describe = "$PRELAUNCH_KEY=$commandLine"
}

if (-not $changed) {
    Write-Host "[mcsync] instance.cfg 已是目标状态，未改动（不产生新备份）" -ForegroundColor Green
    Write-Host "[mcsync] 完成（$Mode 模式）" -ForegroundColor Green
    exit 0
}

$backup = Get-BackupPath $cfgPath
Copy-Item -LiteralPath $cfgPath -Destination $backup -Force
Write-Host "[mcsync] 备份：$backup" -ForegroundColor Green

$text = ($result -join $split.Eol) + $split.Eol
Write-TextNoBom $cfgPath $text

# 回读校验
$check = Split-Ini (Read-Text $cfgPath)
$problem = $null
if ($Mode -eq "javaagent") {
    $sec = Find-Section -Lines $check.Lines -Name $SECTION
    if ($null -eq $sec) { $problem = "缺少 [$SECTION] 段" }
    else {
        $jvm = Get-IniValue -Lines $check.Lines -Section $SECTION -Key "JvmArgs"
        if ($null -eq $jvm -or -not $jvm.Contains($r.Arg)) { $problem = "[$SECTION] 段的 JvmArgs 没写进去" }
    }
    if ($null -eq $problem) {
        $problem = Test-PatchedCfg -Before $before -After $check.Lines -Section $SECTION -Key "JvmArgs" -Value $jvm
    }
} else {
    $problem = Test-PatchedCfg -Before $before -After $check.Lines -Section $SECTION -Key $PRELAUNCH_KEY -Value ($commandLine)
}

if ($null -ne $problem) {
    Copy-Item -LiteralPath $backup -Destination $cfgPath -Force
    Stop-Install "回读校验失败，已还原备份：$problem" 3
}

$secNow = Find-Section -Lines $check.Lines -Name $SECTION
$lineNo = 0
for ($i = $secNow.Start; $i -le $secNow.End; $i++) {
    if ($check.Lines[$i].Trim() -eq ($describe)) { $lineNo = $i + 1 }
}
Write-Host "[mcsync] instance.cfg 第 $lineNo 行（[$SECTION] 段内）：$describe" -ForegroundColor Green
Write-Host "[mcsync] 完成（$Mode 模式）。启动器点「启动」时会先同步再进游戏。" -ForegroundColor Green
exit 0
