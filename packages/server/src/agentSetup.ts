/**
 * 客户端「一键接入」脚本。
 *
 * 形态（2026-11-25 与需求方定稿）：Windows 上给的是**一个 .cmd**，双击就行。
 *  - `setupCmd()` 生成 .cmd：内含服务端地址与提交令牌，负责把 `setupPs1()` 落到 %TEMP% 再执行。
 *    因为要带令牌，这个端点**必须登录**（管理台下载），不是公开端点。
 *  - `setupPs1()` 生成 PowerShell 主体：枚举 Prism 实例 → 弹窗选一个 → 装 jar 与配置 →
 *    把 -javaagent 追加进 instance.cfg。**不含任何口令**，所以走公开端点，.cmd 通过参数传令牌。
 *
 * 为什么不像 0.4.0 的 install 脚本那样只给「一行命令」：
 * 那版要人自己 cd 到脚本所在目录、手填到 `.minecraft` 一级的路径、还要把 -javaagent 手抄进启动器。
 * 需求方原话「都说了是给小白级别使用的」——所以这里把三件事全自动化。
 *
 * ⚠️ 实现注意：PowerShell 的转义符是反引号，而反引号在 TS 模板字符串里是定界符。
 * 所以本文件里的 PS 代码**一律不用 `n 这类转义**，换行一律走 $NL = [Environment]::NewLine。
 */

export function setupCmd(raw: { serverUrl: string; submitToken: string }): string {
  const server = (raw.serverUrl || "").replace(/\/+$/, "");
  const token = (raw.submitToken ?? "").replace(/"/g, "");
  return `@echo off
setlocal
title Minecraft pack sync - setup
set "SERVER=${server}"
set "TOKEN=${token}"
set "PS1=%TEMP%\\mcsync-setup.ps1"

echo.
echo   Minecraft pack sync - one click setup
echo   server: %SERVER%
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Invoke-WebRequest -UseBasicParsing -Uri '%SERVER%/api/agent/setup.ps1' -OutFile '%PS1%' } catch { Write-Host ('download failed: ' + \$_.Exception.Message) -ForegroundColor Red; exit 1 }"
if errorlevel 1 (
  echo.
  echo   Cannot reach the server. Check the network and the address above.
  echo.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" -Server "%SERVER%" -Token "%TOKEN%"
set "RC=%ERRORLEVEL%"

del "%PS1%" >nul 2>nul
echo.
if "%RC%"=="0" (
  echo   Done.
) else (
  echo   Finished with code %RC% - see the message above.
)
echo.
pause
exit /b %RC%
`;
}

/** PowerShell 主体。开头带 BOM：PS 5.1 读 UTF-8 无 BOM 文件会按 ANSI(CP936) 解码，中文乱码且会语法报错。 */
export function setupPs1(): string {
  return `\ufeff<#
============================================================
Minecraft 整合包同步 —— 一键接入脚本
由服务端生成，请不要手改；要改去管理台重新下载。

它会做四件事：
  1. 找到本机的 Prism 启动器实例（读 prismlauncher.cfg，找不到就让你手选）
  2. 弹一个列表，让你选要接入哪个整合包实例
  3. 把同步 agent 和配置放进那个实例的 .minecraft\\.mcsync
  4. 把 -javaagent 追加进该实例的启动参数（原参数保留，先备份）

前提：Prism 启动器要完全退出（它退出时会用内存里的配置覆盖 instance.cfg）。
============================================================
#>
param(
  [Parameter(Mandatory = $true)][string]$Server,
  [Parameter(Mandatory = $true)][string]$Token,
  [switch]$DryRun,
  [switch]$Auto,
  [string]$Instance = ''
)

$ErrorActionPreference = 'Stop'
$NL = [Environment]::NewLine
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

Write-Host ""
$script:silent = [bool]($Auto -or $Instance -or $DryRun)
function Write-Step($m) { Write-Host ""; Write-Host "== $m" -ForegroundColor Cyan }
function Write-Ok($m) { Write-Host "   OK  $m" -ForegroundColor Green }
function Write-Warn2($m) { Write-Host "   !!  $m" -ForegroundColor Yellow }
function Write-Err($m) { Write-Host "   XX  $m" -ForegroundColor Red }
function Show-Msg($text, $title = '整合包同步') {
  if ($script:silent) { return }
  [void][System.Windows.Forms.MessageBox]::Show($text, $title, 'OK', 'Information')
}
function Show-Err($text, $title = '整合包同步 - 出错了') {
  if ($script:silent) { Write-Host $text -ForegroundColor Red; return }
  [void][System.Windows.Forms.MessageBox]::Show($text, $title, 'OK', 'Error')
}

# ---------- 1. Prism 必须关闭 ----------
Write-Step '检查 Prism 启动器是否已退出'
$prism = Get-Process -Name 'prismlauncher', 'PrismLauncher' -ErrorAction SilentlyContinue
if ($prism) {
  if ($DryRun) {
    Write-Warn2 'Prism 正在运行（DryRun 只读，不拦）'
  } else {
    Show-Err ('Prism 启动器还开着。' + $NL + $NL + '请把它完全退出（不是最小化，右键托盘图标退出），再重新双击这个安装器。')
    exit 3
  }
}
if (-not $prism) { Write-Ok 'Prism 未运行' }

# ---------- 2. 找 instances 目录 ----------
Write-Step '查找 Prism 实例目录'

function Get-InstanceDirs {
  $out = New-Object System.Collections.Generic.List[string]
  $cfgs = New-Object System.Collections.Generic.List[string]
  if ($env:APPDATA) {
    $cfgs.Add((Join-Path $env:APPDATA 'PrismLauncher\\prismlauncher.cfg'))
  }
  if ($env:LOCALAPPDATA) {
    $cfgs.Add((Join-Path $env:LOCALAPPDATA 'Programs\\PrismLauncher\\prismlauncher.cfg'))
    $cfgs.Add((Join-Path $env:LOCALAPPDATA 'PrismLauncher\\prismlauncher.cfg'))
  }
  $pf = $env:ProgramFiles
  if ($pf) { $cfgs.Add((Join-Path $pf 'PrismLauncher\\prismlauncher.cfg')) }

  foreach ($c in $cfgs) {
    if (-not (Test-Path -LiteralPath $c)) { continue }
    $m = Select-String -LiteralPath $c -Pattern '^\\s*InstanceDir\\s*=\\s*(.+)$' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($m) {
      $v = $m.Matches[0].Groups[1].Value.Trim().Trim('"').Trim("'")
      if ($v) { $out.Add($v) }
    }
  }
  if ($env:APPDATA) { $out.Add((Join-Path $env:APPDATA 'PrismLauncher\\instances')) }
  foreach ($drv in (Get-PSDrive -PSProvider FileSystem | Select-Object -ExpandProperty Root)) {
    $out.Add((Join-Path $drv 'PrismLauncher\\instances'))
    $out.Add((Join-Path $drv 'Program Files\\PrismLauncher\\instances'))
  }
  return @($out | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } | Select-Object -Unique)
}

$instanceDirs = @(Get-InstanceDirs)
$instances = New-Object System.Collections.Generic.List[object]
foreach ($d in $instanceDirs) {
  Get-ChildItem -LiteralPath $d -Directory -ErrorAction SilentlyContinue | ForEach-Object {
    $mc = Join-Path $_.FullName '.minecraft'
    if (Test-Path -LiteralPath (Join-Path $mc 'mods') -PathType Container) {
      $instances.Add([pscustomobject]@{
        Name    = $_.Name
        Dir     = $_.FullName
        McDir   = $mc
        InstCfg = (Join-Path $_.FullName 'instance.cfg')
      })
    }
  }
}
$instances = @($instances | Sort-Object Name -Unique)

if ($instances.Count -eq 0) {
  Write-Warn2 '没找到带 mods 目录的 Prism 实例，改为手动选择 .minecraft 目录'
  $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
  $dlg.Description = '请选到整合包实例里的 .minecraft 目录（里面能看到 mods 文件夹）'
  if ($dlg.ShowDialog() -ne 'OK') { Show-Err '没有选择目录，已取消。'; exit 2 }
  $mcDir = $dlg.SelectedPath
  if (-not (Test-Path -LiteralPath (Join-Path $mcDir 'mods') -PathType Container)) {
    Show-Err ('选的目录里没有 mods 文件夹：' + $NL + $mcDir + $NL + $NL + '要选到 .minecraft 这一级。')
    exit 2
  }
  $parentDir = Split-Path $mcDir -Parent
  $instances = @([pscustomobject]@{
    Name    = (Split-Path $parentDir -Leaf)
    Dir     = $parentDir
    McDir   = $mcDir
    InstCfg = (Join-Path $parentDir 'instance.cfg')
  })
} else {
  Write-Ok ('找到 ' + $instances.Count + ' 个实例')
}

# ---------- 3. 弹窗选实例 ----------
Write-Step '选择要接入的整合包实例'

$form = New-Object System.Windows.Forms.Form
$form.Text = '整合包同步 - 选择实例'
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.ClientSize = New-Object System.Drawing.Size(620, 380)
$form.TopMost = $true

$lbl = New-Object System.Windows.Forms.Label
$lbl.Text = '选一个要接入同步的整合包实例，然后点「接入」：'
$lbl.SetBounds(14, 12, 580, 20)
$form.Controls.Add($lbl) | Out-Null

$list = New-Object System.Windows.Forms.ListBox
$list.SetBounds(14, 38, 592, 250)
$list.Font = New-Object System.Drawing.Font('Segoe UI', 10)
foreach ($it in $instances) { [void]$list.Items.Add($it.Name) }
$preferred = $instances | Where-Object { $_.Name -match 'GT|Greg|Horizon' } | Select-Object -First 1
if ($preferred) { $list.SelectedItem = $preferred.Name } elseif ($instances.Count -gt 0) { $list.SelectedIndex = 0 }
$form.Controls.Add($list) | Out-Null

$hint = New-Object System.Windows.Forms.Label
$hint.Text = '会装到该实例的 .minecraft\\.mcsync，并把 -javaagent 加进启动参数（原参数保留）。'
$hint.SetBounds(14, 296, 592, 34)
$hint.ForeColor = [System.Drawing.Color]::DimGray
$form.Controls.Add($hint) | Out-Null

$btnOk = New-Object System.Windows.Forms.Button
$btnOk.Text = '接入'
$btnOk.SetBounds(424, 336, 84, 30)
$btnOk.DialogResult = 'OK'
$form.Controls.Add($btnOk) | Out-Null

$btnCancel = New-Object System.Windows.Forms.Button
$btnCancel.Text = '取消'
$btnCancel.SetBounds(522, 336, 84, 30)
$btnCancel.DialogResult = 'Cancel'
$form.Controls.Add($btnCancel) | Out-Null

$form.AcceptButton = $btnOk
$form.CancelButton = $btnCancel

if ($Instance) {
  $target = $instances | Where-Object { $_.Name -eq $Instance } | Select-Object -First 1
  if (-not $target) { Write-Err ('没有名为 ' + $Instance + ' 的实例'); exit 2 }
  Write-Ok ('按名字选中：' + $target.Name)
} elseif ($Auto) {
  $target = $instances | Where-Object { $_.Name -match 'GT|Greg|Horizon' } | Select-Object -First 1
  if (-not $target) { $target = $instances[0] }
  Write-Ok ('Auto 选中：' + $target.Name)
} else {
  if ($form.ShowDialog() -ne 'OK') { Write-Host '已取消。'; exit 0 }
  if ($list.SelectedIndex -lt 0) { Show-Err '没有选中实例。'; exit 2 }
  $target = $instances | Where-Object { $_.Name -eq $list.SelectedItem.ToString() } | Select-Object -First 1
}
Write-Ok ('选中：' + $target.Name)
Write-Host ('      ' + $target.McDir) -ForegroundColor DarkGray

# ---------- 4. 装 jar 与配置 ----------
$agentDir = Join-Path $target.McDir '.mcsync'
$jarPath = Join-Path $agentDir 'gtnh-sync-agent.jar'
$cfgPath = Join-Path $agentDir 'agent-config.json'
$bootPath = Join-Path $agentDir 'gtnh-sync-bootstrap.jar'
# instance.cfg 里的路径**一律用正斜杠**：Prism 的 INI 读反斜杠会把 \X 当成转义吃掉
# （2026-11-26 实测：写成反斜杠后 Prism 重写时会变成 E:rismLaunchernstances…，游戏起不来）
$posixJar = $jarPath -replace '\\\\', '/'
$posixBoot = $bootPath -replace '\\\\', '/'
$posixCfg = $cfgPath -replace '\\\\', '/'
$agentArg = '-javaagent:' + $posixBoot + '=' + $posixCfg
if ($posixBoot -match '\\s') { $agentArg = '-javaagent:"' + $posixBoot + '=' + $posixCfg + '"' }

# 已有的配置要继承：keepGlobs / ignoreGlobs / accounts / fullCheck 这些是人手工调过的，
# 用默认值覆盖会直接导致客户端把该留的文件当多余删掉（2026-11-26 就这么删了 279 个文件）。
$carry = $null
$carryFrom = ''
foreach ($cand in @($cfgPath, (Join-Path $target.Dir 'gtnh-sync\\gtnh-sync-agent.json'), (Join-Path $target.Dir 'gtnh-sync\\agent-config.json'))) {
  if (Test-Path -LiteralPath $cand) {
    try {
      $carry = Get-Content -LiteralPath $cand -Raw | ConvertFrom-Json
      $carryFrom = $cand
      break
    } catch { $carry = $null }
  }
}

$oldCfg = Join-Path $target.Dir 'gtnh-sync\\gtnh-sync-agent.json'
if (Test-Path -LiteralPath $oldCfg) {
  Write-Warn2 ('检测到旧的 gtnh-sync 安装：' + $oldCfg)
  Write-Warn2 'keepGlobs / 账号映射会从它继承过来；旧目录不会自动删，接入成功后可手工删掉。'
}
if ($carry) { Write-Ok ('继承已有配置：' + $carryFrom) }

if ($DryRun) {
  Write-Step 'DryRun：只显示计划，不写任何文件'
  Write-Host ('  实例       ' + $target.Name)
  Write-Host ('  .minecraft ' + $target.McDir)
  Write-Host ('  agent 目录 ' + $agentDir)
  Write-Host ('  启动参数   ' + $agentArg)
  exit 0
}

Write-Step '下载 agent'
New-Item -ItemType Directory -Force -Path $agentDir | Out-Null
try {
  Invoke-WebRequest -UseBasicParsing -Uri ($Server + '/agent/latest.jar') -OutFile $jarPath
} catch {
  Write-Err ('下载失败：' + $_.Exception.Message)
  Show-Err ('连不上服务端：' + $Server + $NL + $NL + $_.Exception.Message)
  exit 4
}
Write-Ok ('已下载 ' + (Get-Item -LiteralPath $jarPath).Length + ' 字节')

# 自更新壳：从内嵌 base64 释放（服务端不提供壳的下载端点），校验长度与 sha256。
Write-Step '安装自更新壳'
$bootB64 = @'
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
'@
$bootOk = $false
try {
  $bootBytes = [Convert]::FromBase64String(($bootB64 -replace '\\s', ''))
  [System.IO.File]::WriteAllBytes($bootPath, $bootBytes)
  $bootLen = (Get-Item -LiteralPath $bootPath).Length
  $bootSha = (Get-FileHash -LiteralPath $bootPath -Algorithm SHA256).Hash.ToLower()
  if (($bootLen -eq 6172) -and ($bootSha -eq '677b6280fa7a96c555905a265fdf4b8d5a35193c7955af6fda78022e975b3915')) {
    $bootOk = $true
    Write-Ok ('自更新壳已就位（' + $bootLen + ' 字节），以后换版本自动生效')
  } else {
    Write-Warn2 ('壳校验不符（' + $bootLen + ' 字节），回退为直接挂 agent')
  }
} catch {
  Write-Warn2 ('壳写入失败：' + $_.Exception.Message + '，回退为直接挂 agent')
}
if (-not $bootOk) {
  Remove-Item -LiteralPath $bootPath -Force -ErrorAction SilentlyContinue
  # 回退：指向 agent 本体，功能照常，只是以后升级要手工换 jar
  $agentArg = '-javaagent:' + $posixJar + '=' + $posixCfg
  if ($posixJar -match '\\s') { $agentArg = '-javaagent:"' + $posixJar + '=' + $posixCfg + '"' }
}


Write-Step '写配置'
$cfg = [ordered]@{
  serverUrl              = $Server
  instancePath           = $target.McDir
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

# 继承已有配置里人手工调过的字段（这些字段丢一个就可能删错文件）
if ($carry) {
  if ($carry.keepGlobs) {
    $merged = @(@($carry.keepGlobs) + @('mods/*.jar.disabled')) | Where-Object { $_ } | Select-Object -Unique
    $cfg.keepGlobs = @($merged)
  }
  if ($carry.ignoreGlobs) {
    $cfg.ignoreGlobs = @(@($carry.ignoreGlobs) + @('**/*.log')) | Where-Object { $_ } | Select-Object -Unique
  }
  if ($carry.accounts) { $cfg.accounts = $carry.accounts }
  if ($null -ne $carry.fullCheck) { $cfg.fullCheck = $carry.fullCheck }
  if ($carry.usernameWaitSeconds) { $cfg.usernameWaitSeconds = $carry.usernameWaitSeconds }
  if ($carry.defaultProfile) { $cfg.defaultProfile = $carry.defaultProfile }
}
$json = $cfg | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText($cfgPath, $json, (New-Object System.Text.UTF8Encoding($false)))


# ---------- 5. 改 instance.cfg ----------
Write-Step '把 -javaagent 写进启动参数'
if (-not (Test-Path -LiteralPath $target.InstCfg)) {
  Write-Warn2 '这个实例没有 instance.cfg（可能不是 Prism），跳过自动挂载'
  Write-Host ''
  Write-Host '  请手动把下面这行加进启动器的 JVM 参数：' -ForegroundColor Yellow
  Write-Host ('  ' + $agentArg) -ForegroundColor White
} else {
  $stamp = Get-Date -Format 'yyyyMMddHHmmss'
  $bak = $target.InstCfg + '.bak-mcsync-' + $stamp
  Copy-Item -LiteralPath $target.InstCfg -Destination $bak -Force
  Write-Ok ('已备份 ' + (Split-Path $bak -Leaf))

  $lines = [System.IO.File]::ReadAllLines($target.InstCfg)
  $jvmOld = $null
  $body = New-Object System.Collections.Generic.List[string]
  foreach ($ln in $lines) {
    $eq = $ln.IndexOf('=')
    if ($eq -gt 0) {
      $key = $ln.Substring(0, $eq).Trim()
      if ($key -eq 'OverrideJavaArgs') { continue }
      if ($key -eq 'JvmArgs') { $jvmOld = $ln.Substring($eq + 1); continue }
    }
    $body.Add($ln)
  }

  # 取出原有 JVM 参数，剔掉旧的同步器 -javaagent（mcsync / gtnh-sync 任一种写法），其余保留
  $existing = ''
  if ($jvmOld) { $existing = $jvmOld.Trim().Trim('"') }
  if ($existing) {
    $kept = @()
    foreach ($tok in $existing.Split(' ')) {
      $t = $tok.Trim()
      if (-not $t) { continue }
      if ($t -like '"-javaagent:*' -or $t -like '-javaagent:*') {
        if ($t -like '*mcsync*' -or $t -like '*gtnh-sync*') { continue }
      }
      $kept += $tok
    }
    $existing = ($kept -join ' ').Trim()
  }
  $newJvm = $agentArg
  if ($existing) { $newJvm = $existing + ' ' + $agentArg }

  # 这两项必须落在 [General] 段内：Prism 只从 [General] 读 JvmArgs / OverrideJavaArgs。
  # 老实现把两行追加到文件末尾，末尾是 [UI] 段，等于没写（2026-11-29 用户实测发现）。
  $generalIdx = -1
  for ($i = 0; $i -lt $body.Count; $i++) {
    if ($body[$i].Trim() -eq '[General]') { $generalIdx = $i; break }
  }

  $out = New-Object System.Collections.Generic.List[string]
  # 值带空格或 = 时 Prism 自己也用双引号包；照它的格式写，读回来才稳。
  $jvmLine = 'JvmArgs="' + $newJvm + '"'
  $payload = [string[]]@('OverrideJavaArgs=true', $jvmLine)
  if ($generalIdx -ge 0) {
    for ($i = 0; $i -lt $body.Count; $i++) {
      $out.Add($body[$i])
      if ($i -eq $generalIdx) { $out.AddRange($payload) }
    }
  } else {
    $out.Add('[General]')
    $out.AddRange($payload)
    $out.Add('')
    foreach ($ln in $body) { $out.Add($ln) }
  }
  [System.IO.File]::WriteAllLines($target.InstCfg, $out, (New-Object System.Text.UTF8Encoding($false)))

  # 回读校验：两项必须都在 [General] 段内，且其它段里不许有残留。不成立就报错退出，不装成功。
  $sec = ''
  $okJvm = $false
  $okOv = $false
  $stray = $false
  foreach ($ln in [System.IO.File]::ReadAllLines($target.InstCfg)) {
    $t = $ln.Trim()
    if ($t.StartsWith('[') -and $t.EndsWith(']')) { $sec = $t.Substring(1, $t.Length - 2); continue }
    $eq = $ln.IndexOf('=')
    if ($eq -le 0) { continue }
    $key = $ln.Substring(0, $eq).Trim()
    if ($key -eq 'JvmArgs') { if ($sec -eq 'General') { $okJvm = $true } else { $stray = $true } }
    if ($key -eq 'OverrideJavaArgs') { if ($sec -eq 'General') { $okOv = $true } else { $stray = $true } }
  }
  if ((-not $okJvm) -or (-not $okOv) -or $stray) {
    Write-Err '写入校验失败：JvmArgs / OverrideJavaArgs 没落在 [General] 段'
    Show-Err ('instance.cfg 写入位置不对，已备份为：' + $NL + $bak + $NL + $NL + '请把这个文件发给维护者。')
    exit 5
  }
  if ($existing) { Write-Ok 'instance.cfg 已更新（原有 JVM 参数已保留）' } else { Write-Ok 'instance.cfg 已更新' }
}

# ---------- 6. 收尾 ----------
$logPath = Join-Path $agentDir 'setup.log'
$summary = @(
  '接入完成：' + $target.Name
  ''
  '  agent 目录 : ' + $agentDir
  '  启动参数   : ' + $agentArg
  '  实例目录   : ' + $target.McDir
  ''
  '下次在 Prism 里启动这个实例就会开始同步。'
  '第一局会按库里的内容对齐 mods（可能要下载一会儿），对齐完再进游戏。'
) -join $NL
[System.IO.File]::WriteAllText($logPath, $summary, (New-Object System.Text.UTF8Encoding($false)))
Write-Step '完成'
Write-Host $summary -ForegroundColor Green
Show-Msg $summary
exit 0
`;
}
