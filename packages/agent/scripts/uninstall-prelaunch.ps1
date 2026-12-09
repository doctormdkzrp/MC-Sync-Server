#requires -Version 5.1
<#
.SYNOPSIS
从 Prism Launcher 里摘掉 GTNH ServerSync 的接入配置。

.DESCRIPTION
默认行为：删掉 <实例>/instance.cfg 里 [General] 段的 PreLaunchCommand 行，
其它行（JvmArgs、OverrideJavaArgs、UI 设置、安装后手改过的值）一律不动，
.mcsync 下的日志与状态文件保留。

加 -RestoreBackup 则先把 instance.cfg 还原成「安装前原文」——取最早那份
instance.cfg.bak-mcsync-<时间戳> 备份（最晚的备份可能已经带上后续安装或手改的内容，
还原它反而会把 PreLaunchCommand 带回来），还原后再把该行清掉。

.PARAMETER Instance
实例目录，或 prismlauncher.cfg 里能查到的实例名。

.EXAMPLE
.\uninstall-prelaunch.ps1 -Instance "E:\PrismLauncher\instances\GTNH"

.EXAMPLE
.\uninstall-prelaunch.ps1 -Instance GTNH -RestoreBackup
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string]$Instance,

    [switch]$RestoreBackup,
    [string]$PrismCfg = ""
)

$ErrorActionPreference = "Stop"
$PRELAUNCH_KEY = "PreLaunchCommand"
$SECTION = "General"

function Stop-Uninstall([string]$Message, [int]$Code = 2) {
    Write-Host "[mcsync] $Message" -ForegroundColor Red
    exit $Code
}

function Read-Text([string]$Path) { return [System.IO.File]::ReadAllText($Path) }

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
    Stop-Uninstall "实例目录不存在：$Value"
}

$instDir = Resolve-InstanceDir $Instance $PrismCfg
$cfgPath = Join-Path $instDir "instance.cfg"
if (-not (Test-Path -LiteralPath $cfgPath)) {
    Stop-Uninstall "实例目录里没有 instance.cfg：$instDir"
}

if ($RestoreBackup) {
    $backups = @(Get-ChildItem -LiteralPath (Split-Path -Parent $cfgPath) -Filter "instance.cfg.bak-mcsync-*" -File |
        Sort-Object Name)
    if ($backups.Count -eq 0) { Stop-Uninstall "没有找到 instance.cfg.bak-mcsync-* 备份" }
    Copy-Item -LiteralPath $backups[0].FullName -Destination $cfgPath -Force
    Write-Host "[mcsync] 已还原安装前原文：$($backups[0].Name)" -ForegroundColor Green
    # 备份里若还带着 PreLaunchCommand 行，下面的删除逻辑会把它清掉。
}

$split = Split-Ini (Read-Text $cfgPath)
$lines = $split.Lines
$sec = Find-Section -Lines $lines -Name $SECTION
if ($null -eq $sec) {
    Write-Host "[mcsync] instance.cfg 里没有 [$SECTION] 段，无需处理" -ForegroundColor Green
    exit 0
}

$keyPattern = '^\s*' + [regex]::Escape($PRELAUNCH_KEY) + '\s*='
$kept = [System.Collections.Generic.List[string]]::new()
$removed = @()
for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($i -gt $sec.Start -and $i -le $sec.End -and $lines[$i] -match $keyPattern) {
        $removed += $lines[$i]
        continue
    }
    $kept.Add($lines[$i])
}

if ($removed.Count -eq 0) {
    Write-Host "[mcsync] [$SECTION] 段里没有 $PRELAUNCH_KEY，已经是干净的" -ForegroundColor Green
    exit 0
}

# 备份一份再改，出问题还能手工退回
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = "$cfgPath.bak-mcsync-uninstall-$stamp"
Copy-Item -LiteralPath $cfgPath -Destination $backup -Force

Write-TextNoBom $cfgPath (($kept -join $split.Eol) + $split.Eol)

# 回读校验：该行没了，其它行（尤其 JvmArgs）都在
$after = (Split-Ini (Read-Text $cfgPath)).Lines
$afterSet = @{}
foreach ($l in $after) {
    if (-not $afterSet.ContainsKey($l)) { $afterSet[$l] = 0 }
    $afterSet[$l] = $afterSet[$l] + 1
}
foreach ($l in $lines) {
    if ($l -match $keyPattern) { continue }
    if (-not $afterSet.ContainsKey($l) -or $afterSet[$l] -le 0) {
        Copy-Item -LiteralPath $backup -Destination $cfgPath -Force
        Stop-Uninstall "回读校验失败（原有行丢失：$l），已还原备份" 3
    }
    $afterSet[$l] = $afterSet[$l] - 1
}
$still = $false
foreach ($l in $after) { if ($l -match $keyPattern) { $still = $true } }
if ($still) {
    Copy-Item -LiteralPath $backup -Destination $cfgPath -Force
    Stop-Uninstall "回读校验失败（$PRELAUNCH_KEY 还在），已还原备份" 3
}

Write-Host "[mcsync] 已删除：$($removed -join '；')" -ForegroundColor Green
Write-Host "[mcsync] 改动前备份：$backup（保留，需要时手工还原）" -ForegroundColor Green
Write-Host "[mcsync] .mcsync 下的日志与状态文件未动。" -ForegroundColor Green
exit 0
