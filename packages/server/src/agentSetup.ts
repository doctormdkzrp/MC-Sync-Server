/**
 * 客户端「一键接入」脚本。
 *
 * 形态（2026-11-25 与需求方定稿，WO-17 改造）：
 *  - `setupCmd()` 生成 .cmd：内含服务端地址与提交令牌，负责把自身与 `setupPs1()` 落到
 *    `%LOCALAPPDATA%\MCSync\` 固定目录再执行。因为要带令牌，这个端点**必须登录**（管理台下载）。
 *  - `setupPs1()` 生成 PowerShell 主体：枚举 Prism 实例 → 弹窗选一个 → 安装/修复接线、
 *    临时停用、恢复同步、查看状态。**不含任何口令**，所以走公开端点，.cmd 通过参数传令牌。
 *
 * 为什么不像 0.4.0 的 install 脚本那样只给「一行命令」：
 * 那版要人自己 cd 到脚本所在目录、手填到 `.minecraft` 一级的路径、还要把 -javaagent 手抄进启动器。
 * 需求方原话「都说了是给小白级别使用的」——所以这里把三件事全自动化。
 *
 * ⚠️ 实现注意：PowerShell 的转义符是反引号，而反引号在 TS 模板字符串里是定界符。
 * 所以本文件里的 PS 代码**一律不用 `n 这类转义**，换行一律走 $NL = [Environment]::NewLine。
 */

import { postExitWrapperCmd, prelaunchWrapperCmd } from "./admin/agentSetup.js";

function asciiOnly(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, "");
}

export function setupCmd(raw: { serverUrl: string; submitToken: string }): string {
  const server = asciiOnly((raw.serverUrl || "").replace(/\/+$/, "").replace(/["\r\n]/g, ""));
  const token = asciiOnly((raw.submitToken ?? "").replace(/["\r\n]/g, ""));
  return `@echo off
setlocal enableextensions
title Minecraft pack sync - setup
set "SERVER=${server}"
set "TOKEN=${token}"
set "APPDIR=%LOCALAPPDATA%\\MCSync"
set "SELF=%~f0"
set "FIXED=%APPDIR%\\mcsync-setup.cmd"
set "PS1=%APPDIR%\\mcsync-setup.ps1"

echo.
echo   Minecraft pack sync - one click setup
echo   server: %SERVER%
echo.

if not defined LOCALAPPDATA (
  echo   LOCALAPPDATA is not set; cannot install to a stable location.
  pause
  exit /b 1
)
if not exist "%APPDIR%" mkdir "%APPDIR%"

set "FRESH=0"
if /i not "%SELF%"=="%FIXED%" (
  set "FRESH=1"
  copy /y "%SELF%" "%FIXED%" >nul
)

if "%FRESH%"=="1" goto download_ps1
if not exist "%PS1%" goto download_ps1
goto run

:download_ps1
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 30 -Uri '%SERVER%/api/agent/setup.ps1' -OutFile '%PS1%' } catch { Write-Host ('download failed: ' + $_.Exception.Message) -ForegroundColor Red; exit 1 }"
if errorlevel 1 (
  echo.
  echo   Cannot reach the server. Check the network and the address above.
  echo.
  pause
  exit /b 1
)

:run
powershell -NoProfile -Sta -ExecutionPolicy Bypass -File "%PS1%" -Server "%SERVER%" -Token "%TOKEN%" %*
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo   Finished with code %RC% - see the message above.
  pause
)
exit /b %RC%
`;
}

/** PowerShell 主体。开头带 BOM：PS 5.1 读 UTF-8 无 BOM 文件会按 ANSI(CP936) 解码，中文乱码且会语法报错。 */
export function setupPs1(): string {
  const pre = prelaunchWrapperCmd({ serverUrl: "http://127.0.0.1:38080" });
  const post = postExitWrapperCmd({ serverUrl: "http://127.0.0.1:38080" });
  return "\ufeff" + String.raw`<#
============================================================
Minecraft 整合包同步 —— 接入器（持久入口 + 停用/恢复）
由服务端生成，请不要手改；要改去管理台重新下载。
============================================================
#>
param(
  [string]$Server = '',
  [string]$Token = '',
  [switch]$DryRun,
  [switch]$Auto,
  [string]$Instance = '',
  [ValidateSet('gui', 'install', 'disable', 'restore', 'status', 'shortcuts')][string]$Action = 'gui',
  [string]$InstanceDir = '',
  [switch]$NoShortcuts
)

$ErrorActionPreference = 'Stop'
$NL = [Environment]::NewLine
try { Add-Type -AssemblyName System.Windows.Forms } catch {}
try { Add-Type -AssemblyName System.Drawing } catch {}
try { Add-Type -AssemblyName System.IO.Compression.FileSystem } catch {}

$script:AppDir = ''
$script:FixedCmd = ''
if ($env:LOCALAPPDATA) {
  $script:AppDir = Join-Path $env:LOCALAPPDATA 'MCSync'
  $script:FixedCmd = Join-Path $script:AppDir 'mcsync-setup.cmd'
}

$script:GuiCombo = $null
$script:GuiDirs = New-Object System.Collections.Generic.List[string]
$script:GuiLabel = $null

$script:PreWrapper = @'
${pre}'@
$script:PostWrapper = @'
${post}'@

function Write-Step($m) { Write-Host ''; Write-Host ('== ' + $m) -ForegroundColor Cyan }
function Write-Ok($m) { Write-Host ('   OK  ' + $m) -ForegroundColor Green }
function Write-Warn2($m) { Write-Host ('   !!  ' + $m) -ForegroundColor Yellow }
function Write-Err($m) { Write-Host ('   XX  ' + $m) -ForegroundColor Red }

function Ensure-Shortcuts {
  param([switch]$Force)
  if (-not $script:AppDir) { return }
  if (-not $script:FixedCmd) { return }
  $targets = New-Object System.Collections.Generic.List[string]
  if ($env:USERPROFILE) { [void]$targets.Add((Join-Path $env:USERPROFILE 'Desktop\MCSync 同步配置.lnk')) }
  if ($env:APPDATA) { [void]$targets.Add((Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\MCSync 同步配置.lnk')) }
  foreach ($lnk in $targets) {
    if ((-not $Force) -and (Test-Path -LiteralPath $lnk)) { continue }
    try {
      $dir = Split-Path -Parent $lnk
      if ($dir -and (-not (Test-Path -LiteralPath $dir))) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
      $sh = New-Object -ComObject WScript.Shell
      $sc = $sh.CreateShortcut($lnk)
      $sc.TargetPath = $script:FixedCmd
      $sc.WorkingDirectory = $script:AppDir
      $sc.WindowStyle = 1
      $sc.Description = 'MCSync 同步配置'
      $sc.Save()
    } catch {
      Write-Warn2 ('快捷方式创建失败：' + $_.Exception.Message)
    }
  }
}

function Read-Cfg([string]$path) {
  $raw = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
  $crlf = ([string][char]13) + ([string][char]10)
  $eol = [string][char]10
  if ($raw.Contains($crlf)) { $eol = $crlf }
  $lines = New-Object System.Collections.Generic.List[string]
  foreach ($part in [regex]::Split($raw, '\r?\n')) { [void]$lines.Add($part) }
  if (($lines.Count -gt 0) -and ($lines[$lines.Count - 1] -eq '')) { $lines.RemoveAt($lines.Count - 1) }
  return @{ Lines = $lines; Eol = $eol }
}

function Save-Cfg($doc, [string]$path) {
  $text = ($doc.Lines -join $doc.Eol) + $doc.Eol
  [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))
}

function Find-Section($lines, [string]$name) {
  $hdr = '[' + $name + ']'
  $start = -1
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i].Trim() -eq $hdr) { $start = $i; break }
  }
  if ($start -lt 0) { return $null }
  $end = $lines.Count - 1
  for ($i = $start + 1; $i -lt $lines.Count; $i++) {
    $t = $lines[$i].Trim()
    if ($t.StartsWith('[') -and $t.EndsWith(']')) { $end = $i - 1; break }
  }
  return @{ Start = $start; End = $end }
}

function Get-GeneralLine($lines, [string]$key) {
  $sec = Find-Section $lines 'General'
  if ($null -eq $sec) { return '' }
  $start = $sec['Start']
  $end = $sec['End']
  for ($i = $start + 1; $i -le $end; $i++) {
    $ln = $lines[$i]
    $eq = $ln.IndexOf('=')
    if (($eq -gt 0) -and ($ln.Substring(0, $eq).Trim() -eq $key)) { return $ln }
  }
  return ''
}

function Get-IniValue($lines, [string]$key) {
  $ln = Get-GeneralLine $lines $key
  if ($ln -eq '') { return $null }
  $eq = $ln.IndexOf('=')
  if ($eq -lt 0) { return $null }
  return $ln.Substring($eq + 1)
}

function Set-GeneralRawLine($doc, [string]$key, [string]$line) {
  $lines = $doc.Lines
  $sec = Find-Section $lines 'General'
  if ($null -eq $sec) {
    $lines.Insert(0, $line)
    $lines.Insert(0, '[General]')
    return
  }
  $start = $sec['Start']
  $end = $sec['End']
  $first = -1
  for ($i = $start + 1; $i -le $end; $i++) {
    $ln = $lines[$i]
    $eq = $ln.IndexOf('=')
    if (($eq -gt 0) -and ($ln.Substring(0, $eq).Trim() -eq $key)) {
      if ($first -lt 0) { $first = $i }
      else { $lines.RemoveAt($i); $i = $i - 1; $end = $end - 1 }
    }
  }
  if ($first -ge 0) { $lines[$first] = $line }
  else { $lines.Insert($start + 1, $line) }
}

function Set-GeneralKey($doc, [string]$key, [string]$value) {
  Set-GeneralRawLine $doc $key ($key + '=' + $value)
}

function Remove-GeneralKey($doc, [string]$key) {
  $lines = $doc.Lines
  $sec = Find-Section $lines 'General'
  if ($null -eq $sec) { return }
  $start = $sec['Start']
  $end = $sec['End']
  for ($i = $end; $i -gt $start; $i--) {
    $ln = $lines[$i]
    $eq = $ln.IndexOf('=')
    if (($eq -gt 0) -and ($ln.Substring(0, $eq).Trim() -eq $key)) {
      $lines.RemoveAt($i)
      $end = $end - 1
    }
  }
}

function Get-BackupPath([string]$cfgPath, [string]$tag) {
  $stamp = Get-Date -Format 'yyyyMMddHHmmss'
  $p = $cfgPath + '.bak-mcsync-' + $tag + $stamp
  $n = 1
  while (Test-Path -LiteralPath $p) {
    $p = $cfgPath + '.bak-mcsync-' + $tag + $stamp + '-' + $n
    $n++
  }
  return $p
}

function Get-JarVersion([string]$p) {
  if (-not (Test-Path -LiteralPath $p)) { return '' }
  try {
    $zip = [System.IO.Compression.ZipFile]::OpenRead($p)
    try {
      $e = $zip.GetEntry('META-INF/MANIFEST.MF')
      if ($null -eq $e) { return 'unknown' }
      $sr = New-Object System.IO.StreamReader($e.Open())
      try { $txt = $sr.ReadToEnd() } finally { $sr.Dispose() }
      foreach ($ln in [regex]::Split($txt, '\r?\n')) {
        if ($ln -match '^\s*Implementation-Version:\s*(.+)$') { return $Matches[1].Trim() }
      }
      return 'unknown'
    } finally { $zip.Dispose() }
  } catch {
    return 'unknown'
  }
}

function Resolve-GameDir([string]$instDir) {
  $legacyCfg = Join-Path (Join-Path $instDir '.mcsync') 'agent-config.json'
  if (Test-Path -LiteralPath $legacyCfg) { return $instDir }
  $mc = Join-Path $instDir '.minecraft'
  if (Test-Path -LiteralPath $mc -PathType Container) { return $mc }
  return $instDir
}

function Get-InstanceList {
  $bases = New-Object System.Collections.Generic.List[string]
  $cfgPaths = New-Object System.Collections.Generic.List[string]
  if ($env:APPDATA) { [void]$cfgPaths.Add((Join-Path $env:APPDATA 'PrismLauncher\prismlauncher.cfg')) }
  if ($env:LOCALAPPDATA) { [void]$cfgPaths.Add((Join-Path $env:LOCALAPPDATA 'PrismLauncher\prismlauncher.cfg')) }
  foreach ($c in $cfgPaths) {
    if (-not (Test-Path -LiteralPath $c)) { continue }
    try {
      $pathMatches = @(Select-String -LiteralPath $c -Pattern '^\s*InstanceDir\s*=\s*(.+)$' -ErrorAction SilentlyContinue)
      foreach ($pm in $pathMatches) {
        $v = $pm.Matches[0].Groups[1].Value.Trim().Trim('"').Trim("'")
        if ($v) { [void]$bases.Add($v) }
      }
    } catch {}
  }
  if ($env:APPDATA) { [void]$bases.Add((Join-Path $env:APPDATA 'PrismLauncher\instances')) }
  $out = New-Object System.Collections.Generic.List[object]
  $seen = @{}
  foreach ($b in ($bases | Select-Object -Unique)) {
    if (-not (Test-Path -LiteralPath $b -PathType Container)) { continue }
    Get-ChildItem -LiteralPath $b -Directory -ErrorAction SilentlyContinue | ForEach-Object {
      $cfg = Join-Path $_.FullName 'instance.cfg'
      if (Test-Path -LiteralPath $cfg -PathType Leaf) {
        if (-not $seen.ContainsKey($_.FullName)) {
          $seen[$_.FullName] = $true
          [void]$out.Add([pscustomobject]@{ Name = $_.Name; Dir = $_.FullName })
        }
      }
    }
  }
  return @($out | Sort-Object Name)
}

function Get-TargetInstance {
  if ($InstanceDir) { return $InstanceDir }
  $list = @(Get-InstanceList)
  if ($list.Count -eq 0) { throw '没有找到 Prism 实例，请用 -InstanceDir 指定实例目录' }
  if ($Instance) {
    $hit = $list | Where-Object { $_.Name -eq $Instance } | Select-Object -First 1
    if ($null -eq $hit) { throw ('没有名为 ' + $Instance + ' 的实例') }
    return $hit.Dir
  }
  $pref = $list | Where-Object { $_.Name -match 'GT|Greg|Horizon' } | Select-Object -First 1
  if ($pref) { return $pref.Dir }
  return $list[0].Dir
}

function Get-StatusText([string]$instDir) {
  $cfgPath = Join-Path $instDir 'instance.cfg'
  $gameDir = Resolve-GameDir $instDir
  $agentDir = Join-Path $gameDir '.mcsync'
  $jarPath = Join-Path $gameDir 'gtnh-sync-agent.jar'
  $markerPath = Join-Path $agentDir 'mcsync-disabled.json'
  $doc = Read-Cfg $cfgPath
  $jarTxt = '不存在'
  if (Test-Path -LiteralPath $jarPath) { $jarTxt = '存在（' + (Get-JarVersion $jarPath) + '）' }
  $pre = Get-IniValue $doc.Lines 'PreLaunchCommand'
  $post = Get-IniValue $doc.Lines 'PostExitCommand'
  $ov = Get-IniValue $doc.Lines 'OverrideCommands'
  if ($null -eq $pre) { $pre = '(未设置)' }
  if ($null -eq $post) { $post = '(未设置)' }
  if ($null -eq $ov) { $ov = '(未设置)' }
  $disabled = '无'
  if (Test-Path -LiteralPath $markerPath) { $disabled = '有（' + $markerPath + '）' }
  $lines = @(
    '实例路径: ' + $instDir
    '游戏目录: ' + $gameDir
    'agent 目录: ' + $agentDir
    'jar: ' + $jarTxt
    'PreLaunchCommand: ' + $pre
    'PostExitCommand: ' + $post
    'OverrideCommands: ' + $ov
    '停用标记: ' + $disabled
  )
  return ($lines -join $NL)
}

function Invoke-Install([string]$instDir) {
  if (-not $Server) { throw '缺少 -Server 参数' }
  $cfgPath = Join-Path $instDir 'instance.cfg'
  if (-not (Test-Path -LiteralPath $cfgPath)) { throw ('不是 Prism 实例目录（缺少 instance.cfg）：' + $instDir) }
  $gameDir = Resolve-GameDir $instDir
  $agentDir = Join-Path $gameDir '.mcsync'
  $jarPath = Join-Path $gameDir 'gtnh-sync-agent.jar'
  $agentCfg = Join-Path $agentDir 'agent-config.json'
  $prePath = Join-Path $agentDir 'mcsync-prelaunch.cmd'
  $postPath = Join-Path $agentDir 'mcsync-postexit.cmd'
  $posixAgent = ($agentDir -replace '\\', '/')
  $preValue = 'cmd /c "' + $posixAgent + '/mcsync-prelaunch.cmd"'
  $postValue = 'cmd /c "' + $posixAgent + '/mcsync-postexit.cmd"'
  $server = $Server.TrimEnd('/')

  if ($DryRun) {
    Write-Step 'DryRun：只显示计划，不写任何文件'
    Write-Host ('  实例       ' + $instDir)
    Write-Host ('  游戏目录   ' + $gameDir)
    Write-Host ('  agent 目录 ' + $agentDir)
    Write-Host ('  启动前命令 ' + $preValue)
    Write-Host ('  退出后命令 ' + $postValue)
    return 'DryRun 完成（未写文件）'
  }

  Write-Step '安装 / 修复接线'
  New-Item -ItemType Directory -Force -Path $agentDir | Out-Null

  Write-Step '下载 agent'
  $remoteVer = $null
  try {
    $vr = Invoke-WebRequest -UseBasicParsing -TimeoutSec 15 -Uri ($server + '/agent/version')
    $remoteVer = $vr.Content | ConvertFrom-Json
  } catch { $remoteVer = $null }
  $needDownload = $true
  if (Test-Path -LiteralPath $jarPath) {
    if ($remoteVer -and $remoteVer.sha256) {
      $sha = [System.Security.Cryptography.SHA256]::Create()
      $fs = [System.IO.File]::OpenRead($jarPath)
      try { $h = ([System.BitConverter]::ToString($sha.ComputeHash($fs)) -replace '-', '').ToLower() }
      finally { $fs.Dispose(); $sha.Dispose() }
      if ($h -eq ([string]$remoteVer.sha256).ToLower()) { $needDownload = $false }
    } elseif ($remoteVer -and $remoteVer.version) {
      $lv = Get-JarVersion $jarPath
      if ($lv -and ($lv -ne 'unknown') -and ($lv -eq [string]$remoteVer.version)) { $needDownload = $false }
    }
  }
  if ($needDownload) {
    $tmp = $jarPath + '.part'
    try {
      Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -Uri ($server + '/agent/latest.jar') -OutFile $tmp
    } catch {
      if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
      throw ('下载 agent 失败：' + $_.Exception.Message)
    }
    if (Test-Path -LiteralPath $jarPath) { Remove-Item -LiteralPath $jarPath -Force }
    Move-Item -LiteralPath $tmp -Destination $jarPath -Force
    Write-Ok ('已下载 agent：' + (Get-Item -LiteralPath $jarPath).Length + ' 字节')
  } else {
    Write-Ok '已有同版本 agent，跳过下载'
  }

  [System.IO.File]::WriteAllText($prePath, $script:PreWrapper, (New-Object System.Text.UTF8Encoding($false)))
  [System.IO.File]::WriteAllText($postPath, $script:PostWrapper, (New-Object System.Text.UTF8Encoding($false)))
  Write-Ok ('已写包装器：' + $prePath + ' / ' + (Split-Path $postPath -Leaf))

  if (-not (Test-Path -LiteralPath $agentCfg)) {
    $cfgObj = [ordered]@{
      serverUrl              = $Server
      instancePath           = $gameDir
      submitToken            = $Token
      defaultProfile         = 'default'
      maxSeconds             = 300
      downloadThreads        = 4
      stateFile              = 'state.json'
      logFile                = 'agent.log'
      ignoreGlobs            = @('**/*.disabled', '**/*.part', '**/*.tmp', '**/*.log')
      keepGlobs              = @('mods/*.jar.disabled')
      modsBlocking           = $true
      modsBlockingSeconds    = 300
      modsBlockingFailClosed = $true
    }
    $json = $cfgObj | ConvertTo-Json -Depth 5
    [System.IO.File]::WriteAllText($agentCfg, $json, (New-Object System.Text.UTF8Encoding($false)))
    Write-Ok ('已写配置：' + $agentCfg)
  } else {
    Write-Ok ('已有配置，保持不覆盖：' + $agentCfg)
  }

  Write-Step '更新 instance.cfg'
  $oldText = [System.IO.File]::ReadAllText($cfgPath, [System.Text.Encoding]::UTF8)
  $doc = Read-Cfg $cfgPath
  Set-GeneralKey $doc 'OverrideCommands' 'true'
  Set-GeneralKey $doc 'PreLaunchCommand' $preValue
  Set-GeneralKey $doc 'PostExitCommand' $postValue
  $newText = ($doc.Lines -join $doc.Eol) + $doc.Eol
  $bak = ''
  if ($newText -ne $oldText) {
    $bak = Get-BackupPath $cfgPath ''
    Copy-Item -LiteralPath $cfgPath -Destination $bak -Force
    [System.IO.File]::WriteAllText($cfgPath, $newText, (New-Object System.Text.UTF8Encoding($false)))
    Write-Ok ('已备份：' + (Split-Path $bak -Leaf))
  } else {
    Write-Ok '接线未变化，不重复写备份'
  }

  $doc2 = Read-Cfg $cfgPath
  $ok = ($null -ne (Get-IniValue $doc2.Lines 'OverrideCommands')) -and
        ((Get-IniValue $doc2.Lines 'OverrideCommands') -eq 'true') -and
        ((Get-IniValue $doc2.Lines 'PreLaunchCommand') -eq $preValue) -and
        ((Get-IniValue $doc2.Lines 'PostExitCommand') -eq $postValue)
  if (-not $ok) {
    if ($bak -and (Test-Path -LiteralPath $bak)) { Copy-Item -LiteralPath $bak -Destination $cfgPath -Force }
    throw 'instance.cfg 写后校验失败（三个键未正确落在 [General] 段）'
  }

  $markerPath = Join-Path $agentDir 'mcsync-disabled.json'
  if (Test-Path -LiteralPath $markerPath) {
    Remove-Item -LiteralPath $markerPath -Force
    Write-Ok '已清除停用标记'
  }
  return ('接入完成：' + $instDir + $NL + '  游戏目录: ' + $gameDir + $NL + '  agent 目录: ' + $agentDir + $NL + '  启动前命令: ' + $preValue + $NL + '  退出后命令: ' + $postValue)
}

function Invoke-Disable([string]$instDir) {
  $cfgPath = Join-Path $instDir 'instance.cfg'
  if (-not (Test-Path -LiteralPath $cfgPath)) { throw ('不是 Prism 实例目录（缺少 instance.cfg）：' + $instDir) }
  $gameDir = Resolve-GameDir $instDir
  $agentDir = Join-Path $gameDir '.mcsync'
  $markerPath = Join-Path $agentDir 'mcsync-disabled.json'
  if ($DryRun) {
    Write-Step 'DryRun：只显示计划，不写任何文件'
    Write-Host ('  将摘掉 PreLaunchCommand / PostExitCommand 并写标记：' + $markerPath)
    return 'DryRun 完成（未写文件）'
  }
  if (Test-Path -LiteralPath $markerPath) {
    $doc0 = Read-Cfg $cfgPath
    $p0 = Get-IniValue $doc0.Lines 'PreLaunchCommand'
    $q0 = Get-IniValue $doc0.Lines 'PostExitCommand'
    if ([string]::IsNullOrEmpty($p0) -and [string]::IsNullOrEmpty($q0)) {
      Write-Ok ('当前已是停用状态，标记保留：' + $markerPath)
      return ('当前已是停用状态：' + $instDir + $NL + '  标记文件: ' + $markerPath)
    }
  }
  Write-Step '临时停用同步'
  $doc = Read-Cfg $cfgPath
  $preLine = Get-GeneralLine $doc.Lines 'PreLaunchCommand'
  $postLine = Get-GeneralLine $doc.Lines 'PostExitCommand'
  $bak = Get-BackupPath $cfgPath 'disable-'
  Copy-Item -LiteralPath $cfgPath -Destination $bak -Force
  Remove-GeneralKey $doc 'PreLaunchCommand'
  Remove-GeneralKey $doc 'PostExitCommand'
  Save-Cfg $doc $cfgPath

  $doc2 = Read-Cfg $cfgPath
  if (($null -ne (Get-IniValue $doc2.Lines 'PreLaunchCommand')) -or ($null -ne (Get-IniValue $doc2.Lines 'PostExitCommand'))) {
    Copy-Item -LiteralPath $bak -Destination $cfgPath -Force
    throw '停用写后校验失败，已还原备份'
  }
  if (-not (Test-Path -LiteralPath $agentDir)) { New-Item -ItemType Directory -Force -Path $agentDir | Out-Null }
  $marker = [ordered]@{
    disabledAt        = (Get-Date).ToString('o')
    instanceCfg       = $cfgPath
    backup            = $bak
    preLaunchCommand  = $preLine
    postExitCommand   = $postLine
  }
  [System.IO.File]::WriteAllText($markerPath, ($marker | ConvertTo-Json -Depth 4), (New-Object System.Text.UTF8Encoding($false)))
  Write-Ok ('已摘掉两条命令，备份：' + (Split-Path $bak -Leaf))
  Write-Ok ('停用标记：' + $markerPath)
  return ('已临时停用同步：' + $instDir + $NL + '  标记文件: ' + $markerPath)
}

function Invoke-Restore([string]$instDir) {
  $gameDir = Resolve-GameDir $instDir
  $agentDir = Join-Path $gameDir '.mcsync'
  $markerPath = Join-Path $agentDir 'mcsync-disabled.json'
  if (-not (Test-Path -LiteralPath $markerPath)) { throw '当前没有停用记录，可用「安装 / 修复接线」重建命令' }
  $m = Get-Content -LiteralPath $markerPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $cfgPath = [string]$m.instanceCfg
  if ((-not $cfgPath) -or (-not (Test-Path -LiteralPath $cfgPath))) { $cfgPath = Join-Path $instDir 'instance.cfg' }
  if ($DryRun) {
    Write-Step 'DryRun：只显示计划，不写任何文件'
    Write-Host ('  将恢复：' + $cfgPath)
    return 'DryRun 完成（未写文件）'
  }
  Write-Step '恢复同步'
  $doc = Read-Cfg $cfgPath
  $preLine = [string]$m.preLaunchCommand
  $postLine = [string]$m.postExitCommand
  if ($preLine) { Set-GeneralRawLine $doc 'PreLaunchCommand' $preLine }
  if ($postLine) { Set-GeneralRawLine $doc 'PostExitCommand' $postLine }
  $oldText = [System.IO.File]::ReadAllText($cfgPath, [System.Text.Encoding]::UTF8)
  $newText = ($doc.Lines -join $doc.Eol) + $doc.Eol
  if ($newText -ne $oldText) {
    [System.IO.File]::WriteAllText($cfgPath, $newText, (New-Object System.Text.UTF8Encoding($false)))
  }
  $doc2 = Read-Cfg $cfgPath
  if ($preLine -and ((Get-GeneralLine $doc2.Lines 'PreLaunchCommand') -ne $preLine)) { throw '恢复 PreLaunchCommand 校验失败，停用标记保留' }
  if ($postLine -and ((Get-GeneralLine $doc2.Lines 'PostExitCommand') -ne $postLine)) { throw '恢复 PostExitCommand 校验失败，停用标记保留' }
  Remove-Item -LiteralPath $markerPath -Force
  Write-Ok '两条命令已恢复，停用标记已删除'
  return ('已恢复同步：' + $cfgPath)
}

function Get-GuiInstanceDir {
  if ($null -eq $script:GuiCombo) { return '' }
  $i = $script:GuiCombo.SelectedIndex
  if (($i -lt 0) -or ($i -ge $script:GuiDirs.Count)) { throw '请先选择一个实例' }
  return $script:GuiDirs[$i]
}

function Update-GuiStatus {
  try {
    $d = Get-GuiInstanceDir
    if (-not $d) {
      $script:GuiLabel.Text = '没有找到 Prism 实例。点「浏览...」选择含 instance.cfg 的实例目录。'
      return
    }
    $script:GuiLabel.Text = Get-StatusText $d
  } catch {
    $script:GuiLabel.Text = $_.Exception.Message
  }
}

function Fill-GuiInstances {
  if ($null -eq $script:GuiCombo) { return }
  $script:GuiCombo.Items.Clear()
  $script:GuiDirs.Clear()
  $list = @(Get-InstanceList)
  foreach ($it in $list) {
    [void]$script:GuiCombo.Items.Add($it.Name)
    $script:GuiDirs.Add($it.Dir)
  }
  if ($script:GuiCombo.Items.Count -gt 0) {
    $idx = 0
    $pref = $list | Where-Object { $_.Name -match 'GT|Greg|Horizon' } | Select-Object -First 1
    if ($pref) {
      for ($i = 0; $i -lt $script:GuiDirs.Count; $i++) {
        if ($script:GuiDirs[$i] -eq $pref.Dir) { $idx = $i; break }
      }
    }
    $script:GuiCombo.SelectedIndex = $idx
  }
  Update-GuiStatus
}

function Show-Gui {
  $form = New-Object System.Windows.Forms.Form
  $form.Text = 'MCSync 同步配置'
  $form.StartPosition = 'CenterScreen'
  $form.FormBorderStyle = 'FixedDialog'
  $form.MaximizeBox = $false
  $form.MinimizeBox = $false
  $form.ClientSize = New-Object System.Drawing.Size(760, 380)
  $form.TopMost = $true

  $status = New-Object System.Windows.Forms.Label
  $status.SetBounds(12, 10, 736, 130)
  $status.Text = '正在读取实例状态...'
  $status.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9)
  $form.Controls.Add($status) | Out-Null
  $script:GuiLabel = $status

  $combo = New-Object System.Windows.Forms.ComboBox
  $combo.DropDownStyle = [System.Windows.Forms.ComboBoxStyle]::DropDownList
  $combo.SetBounds(12, 150, 620, 24)
  $form.Controls.Add($combo) | Out-Null
  $script:GuiCombo = $combo
  $script:GuiDirs = New-Object System.Collections.Generic.List[string]

  $btnBrowse = New-Object System.Windows.Forms.Button
  $btnBrowse.Text = '浏览...'
  $btnBrowse.SetBounds(640, 149, 108, 26)
  $form.Controls.Add($btnBrowse) | Out-Null
  $btnBrowse.Add_Click({
    $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
    $dlg.Description = '选择 Prism 实例目录（里面有 instance.cfg）'
    if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
      $p = $dlg.SelectedPath
      if (-not (Test-Path -LiteralPath (Join-Path $p 'instance.cfg'))) {
        [void][System.Windows.Forms.MessageBox]::Show('这个目录里没有 instance.cfg，请选实例目录（不是 .minecraft）', 'MCSync')
      } else {
        $name = Split-Path $p -Leaf
        $idx = $script:GuiDirs.IndexOf($p)
        if ($idx -lt 0) {
          [void]$script:GuiCombo.Items.Add($name)
          $script:GuiDirs.Add($p)
          $idx = $script:GuiDirs.Count - 1
        }
        $script:GuiCombo.SelectedIndex = $idx
        Update-GuiStatus
      }
    }
  })

  $btnInstall = New-Object System.Windows.Forms.Button
  $btnInstall.Text = '安装 / 修复接线'
  $btnInstall.SetBounds(12, 194, 138, 34)
  $form.Controls.Add($btnInstall) | Out-Null
  $btnInstall.Add_Click({
    try {
      $d = Get-GuiInstanceDir
      $r = Invoke-Install $d
      Update-GuiStatus
      [void][System.Windows.Forms.MessageBox]::Show($r, 'MCSync')
    } catch {
      Update-GuiStatus
      [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'MCSync - 出错了', 'OK', 'Error')
    }
  })

  $btnDisable = New-Object System.Windows.Forms.Button
  $btnDisable.Text = '临时停用同步'
  $btnDisable.SetBounds(160, 194, 138, 34)
  $form.Controls.Add($btnDisable) | Out-Null
  $btnDisable.Add_Click({
    try {
      $d = Get-GuiInstanceDir
      $r = Invoke-Disable $d
      Update-GuiStatus
      [void][System.Windows.Forms.MessageBox]::Show($r, 'MCSync')
    } catch {
      Update-GuiStatus
      [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'MCSync - 出错了', 'OK', 'Error')
    }
  })

  $btnRestore = New-Object System.Windows.Forms.Button
  $btnRestore.Text = '恢复同步'
  $btnRestore.SetBounds(308, 194, 138, 34)
  $form.Controls.Add($btnRestore) | Out-Null
  $btnRestore.Add_Click({
    try {
      $d = Get-GuiInstanceDir
      $r = Invoke-Restore $d
      Update-GuiStatus
      [void][System.Windows.Forms.MessageBox]::Show($r, 'MCSync')
    } catch {
      Update-GuiStatus
      [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'MCSync - 出错了', 'OK', 'Error')
    }
  })

  $btnStatus = New-Object System.Windows.Forms.Button
  $btnStatus.Text = '查看状态'
  $btnStatus.SetBounds(456, 194, 138, 34)
  $form.Controls.Add($btnStatus) | Out-Null
  $btnStatus.Add_Click({ Update-GuiStatus })

  $btnShortcut = New-Object System.Windows.Forms.Button
  $btnShortcut.Text = '重建快捷方式'
  $btnShortcut.SetBounds(12, 240, 138, 34)
  $form.Controls.Add($btnShortcut) | Out-Null
  $btnShortcut.Add_Click({
    Ensure-Shortcuts -Force
    [void][System.Windows.Forms.MessageBox]::Show('快捷方式已重建。', 'MCSync')
  })

  $btnClose = New-Object System.Windows.Forms.Button
  $btnClose.Text = '关闭'
  $btnClose.SetBounds(640, 330, 108, 34)
  $btnClose.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
  $form.Controls.Add($btnClose) | Out-Null
  $form.CancelButton = $btnClose

  $combo.Add_SelectedIndexChanged({ Update-GuiStatus })
  $form.Add_Shown({ Fill-GuiInstances })
  [void]$form.ShowDialog()
}

if (-not $NoShortcuts -and ($Action -ne 'shortcuts')) { Ensure-Shortcuts }
if ($Auto -and ($Action -eq 'gui')) { $Action = 'install' }

if ($Action -eq 'gui') {
  Show-Gui
  exit 0
}

$code = 0
try {
  if ($Action -eq 'shortcuts') {
    Ensure-Shortcuts -Force
    Write-Ok '快捷方式已重建'
    exit 0
  }
  $target = Get-TargetInstance
  switch ($Action) {
    'install' { Write-Host (Invoke-Install $target) }
    'disable' { Write-Host (Invoke-Disable $target) }
    'restore' { Write-Host (Invoke-Restore $target) }
    'status' { Write-Host (Get-StatusText $target) }
  }
} catch {
  Write-Err $_.Exception.Message
  $code = 1
}
exit $code
`;
}
