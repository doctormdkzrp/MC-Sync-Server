#Requires -Version 5.1
<#
.SYNOPSIS
    MC-Sync-Server 一键安装脚本（Windows）。

.DESCRIPTION
    安装方式二选一，默认优先计划任务（不依赖第三方工具）：
      * Task（默认）  注册 Windows 计划任务，开机自启 + 失败重启
      * Nssm          用 nssm.exe 注册为 Windows 服务（需自己准备 nssm，或指定 -NssmPath）

    安装布局（与 Linux 侧保持同一套语义）：
      C:\mc-sync\app\packages\server        server 产物（dist + node_modules）
      C:\mc-sync\app\packages\web\dist      前端产物（与服务端默认推导同构）
      C:\mc-sync\config\config.json         配置
      C:\mc-sync\config\submit.token        提交口令
      C:\mc-sync\config\admin.token         管理员口令
      C:\mc-sync\data\                      state / snapshots / admin
      C:\mc-sync\repo\                      整合包文件柜

    幂等：重复执行不会覆盖已有 config.json / token，不会重复注册任务。

.PARAMETER Prefix
    安装根目录，默认 C:\mc-sync。

.PARAMETER RepoRoot
    整合包文件柜目录，默认 <Prefix>\repo。

.PARAMETER Host
    监听地址，默认 127.0.0.1。

.PARAMETER Port
    监听端口，默认 38080。

.PARAMETER Mode
    Task 或 Nssm，默认 Task。

.PARAMETER NssmPath
    nssm.exe 路径（Mode=Nssm 时需要）。

.PARAMETER SkipBuild
    跳过 npm 安装与构建，直接用仓库里已有的 dist。

.PARAMETER DryRun
    只打印将要执行的操作，不做任何修改。

.PARAMETER Help
    显示帮助后退出。

.EXAMPLE
    pwsh -File scripts/install-server.ps1 -DryRun
    pwsh -File scripts/install-server.ps1 -Port 38080 -RepoRoot D:\GTNH-Server
    pwsh -File scripts/install-server.ps1 -Mode Nssm -NssmPath C:\tools\nssm.exe
#>
[CmdletBinding()]
param(
    [switch]$Help,
    [switch]$DryRun,
    [string]$Prefix = 'C:\mc-sync',
    [string]$RepoRoot,
    [string]$HostName = '127.0.0.1',
    [int]$Port = 38080,
    [ValidateSet('Task', 'Nssm')]
    [string]$Mode = 'Task',
    [string]$NssmPath,
    [string]$PackName = 'GTNH 2.9.0',
    [string]$ServiceName = 'mc-sync-server',
    [string]$TaskName = 'mc-sync-server',
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# 不用 Get-Help：Windows PowerShell 5.1 对注释帮助的支持依赖当前路径，
# 直接 -File 调用时常常只吐出语法行，看不到正文。这里自己印。
function Show-Usage {
    @'
MC-Sync-Server 一键安装脚本（Windows）

用法：
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-server.ps1 [选项]

选项：
  -Help                 显示本帮助后退出
  -DryRun               只预演，打印将要执行的每一步，不做任何修改
  -Prefix <路径>        安装根目录，默认 C:\mc-sync
  -RepoRoot <路径>      整合包文件柜目录，默认 <Prefix>\repo
  -HostName <地址>      监听地址，默认 127.0.0.1
  -Port <端口>          监听端口，默认 38080
  -Mode <Task|Nssm>     注册方式，默认 Task（计划任务，无需第三方工具）
  -NssmPath <路径>      Mode=Nssm 时的 nssm.exe 路径
  -PackName <名称>      整合包名，默认 "GTNH 2.9.0"
  -ServiceName <名称>   Nssm 服务名，默认 mc-sync-server
  -TaskName <名称>      计划任务名，默认 mc-sync-server
  -SkipBuild            跳过 npm 安装与构建，直接用仓库里已有的 dist

安装布局：
  <Prefix>\app\packages\server\dist     server 产物
  <Prefix>\app\packages\web\dist        前端产物（与服务端默认推导同构）
  <Prefix>\config\config.json           配置
  <Prefix>\config\submit.token          提交口令（随机生成，只打印一次）
  <Prefix>\config\admin.token           管理员口令（随机生成，只打印一次）
  <Prefix>\data\                        state / snapshots / admin
  <Prefix>\repo\                        整合包文件柜

示例：
  powershell -NoProfile -File scripts\install-server.ps1 -DryRun
  powershell -NoProfile -File scripts\install-server.ps1 -Port 38080 -RepoRoot D:\GTNH-Server
  powershell -NoProfile -File scripts\install-server.ps1 -Mode Nssm -NssmPath C:\tools\nssm.exe

幂等：重复执行不覆盖已有 config.json / token，不重复注册任务。
需要管理员权限（注册计划任务或服务）。
'@ | Write-Host
}

if ($Help) {
    Show-Usage
    exit 0
}

# ---------------- 路径 ----------------
$scriptRoot = $PSScriptRoot
$root       = Split-Path -Parent $scriptRoot
$appDir     = Join-Path $Prefix 'app'
$configDir  = Join-Path $Prefix 'config'
$dataDir    = Join-Path $Prefix 'data'
if (-not $RepoRoot -or $RepoRoot -eq '') { $RepoRoot = Join-Path $Prefix 'repo' }
$serverDist = Join-Path $appDir 'packages\server\dist'
$webDist    = Join-Path $appDir 'packages\web\dist'
$configPath = Join-Path $configDir 'config.json'

# ---------------- 输出 ----------------
function Write-Step([string]$Message) { Write-Host "[install] $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message)   { Write-Host "  ok $Message" -ForegroundColor Green }
function Write-Warn([string]$Message) { Write-Host "  warn $Message" -ForegroundColor Yellow }
function Fail([string]$Message)       { Write-Host "  err $Message" -ForegroundColor Red; exit 1 }

# 统一执行入口；DryRun 只打印
function Invoke-Step {
    param([scriptblock]$Action, [string]$Display)
    if ($DryRun) { Write-Host "  `$ $Display" -ForegroundColor DarkGray; return }
    & $Action
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { Fail "$Display 失败（退出码 $LASTEXITCODE）" }
}

function Ensure-Dir([string]$Path) {
    if ($DryRun) { Write-Host "  `$ mkdir $Path" -ForegroundColor DarkGray; return }
    if (-not (Test-Path $Path)) { $null = New-Item -ItemType Directory -Force -Path $Path }
}

# ---------------- 前置检查 ----------------
function Test-Prereq {
    if (-not (Test-Path (Join-Path $root 'packages\server'))) {
        Fail "找不到 $root\packages\server，请在仓库根执行本脚本"
    }
    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) { Fail '找不到 node，请先安装 Node.js >= 20' }
    $ver = (& node -v).TrimStart('v').Split('.')[0]
    if ([int]$ver -lt 20) { Fail "Node.js 版本过低（$(& node -v)），需要 >= 20" }
    Write-Ok "Node.js $(& node -v)"

    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $isAdmin = (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin) {
        if ($DryRun) {
            Write-Warn '当前非管理员：DRY-RUN 只是预演，真正安装需要右键「以管理员身份运行」'
        } else {
            Fail '需要管理员权限（注册计划任务/服务），请右键「以管理员身份运行」'
        }
    }

    if ($Mode -eq 'Nssm') {
        if (-not $NssmPath) {
            $NssmPath = (Get-Command nssm -ErrorAction SilentlyContinue).Source
        }
        if (-not $NssmPath -or -not (Test-Path $NssmPath)) {
            Fail 'Mode=Nssm 需要 -NssmPath 指向 nssm.exe（或用 -Mode Task 走计划任务）'
        }
        Write-Ok "nssm: $NssmPath"
    }
}

# ---------------- 构建 ----------------
function Build-Artifacts {
    if ($SkipBuild) {
        if (-not (Test-Path (Join-Path $root 'packages\server\dist\server.js'))) {
            Fail "-SkipBuild 但 $root\packages\server\dist\server.js 不存在"
        }
        Write-Step '跳过构建，使用已有产物'
        return
    }
    Write-Step '安装依赖并构建 server'
    $serverPkg = Join-Path $root 'packages\server'
    if (Test-Path (Join-Path $serverPkg 'package-lock.json')) {
        Invoke-Step { & npm --prefix $serverPkg ci --no-audit --no-fund } 'npm ci (server)'
    } else {
        Invoke-Step { & npm --prefix $serverPkg install --no-audit --no-fund } 'npm install (server)'
    }
    Invoke-Step { & npm --prefix $serverPkg run build } 'npm run build (server)'

    Write-Step '安装依赖并构建 web'
    $webPkg = Join-Path $root 'packages\web'
    if (Test-Path (Join-Path $webPkg 'package-lock.json')) {
        Invoke-Step { & npm --prefix $webPkg ci --no-audit --no-fund } 'npm ci (web)'
    } else {
        Invoke-Step { & npm --prefix $webPkg install --no-audit --no-fund } 'npm install (web)'
    }
    Invoke-Step { & npm --prefix $webPkg run build } 'npm run build (web)'
}

# ---------------- 文件落地 ----------------
function Install-Files {
    Write-Step "安装程序文件到 $appDir"
    Ensure-Dir (Join-Path $appDir 'packages\server')
    Ensure-Dir (Join-Path $appDir 'packages\web')

    if (-not $DryRun) {
        $targetDist = Join-Path $appDir 'packages\server\dist'
        if (Test-Path $targetDist) { Remove-Item -Recurse -Force $targetDist }
        Copy-Item -Recurse -Force (Join-Path $root 'packages\server\dist') $targetDist
        Copy-Item -Force (Join-Path $root 'packages\server\package.json') (Join-Path $appDir 'packages\server\package.json')
        $lock = Join-Path $root 'packages\server\package-lock.json'
        if (Test-Path $lock) { Copy-Item -Force $lock (Join-Path $appDir 'packages\server\package-lock.json') }

        # 生产依赖：只需要运行期依赖，避免把 devDependencies 带进部署目录
        Push-Location (Join-Path $appDir 'packages\server')
        try {
            & npm ci --omit=dev --no-audit --no-fund | Out-Null
            if ($LASTEXITCODE -ne 0) { Write-Warn '生产依赖安装失败，请手动在 app\packages\server 下执行 npm ci --omit=dev' }
        } finally { Pop-Location }

        $targetWeb = $webDist
        if (Test-Path $targetWeb) { Remove-Item -Recurse -Force $targetWeb }
        Copy-Item -Recurse -Force (Join-Path $root 'packages\web\dist') $targetWeb
    } else {
        Write-Host "  `$ copy packages\server\dist → $serverDist" -ForegroundColor DarkGray
        Write-Host "  `$ copy packages\web\dist → $webDist" -ForegroundColor DarkGray
    }
    Write-Ok '程序文件就位'
}

# ---------------- 口令 ----------------
function New-Token {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

function Ensure-Tokens {
    $submitFile = Join-Path $configDir 'submit.token'
    $adminFile  = Join-Path $configDir 'admin.token'
    $script:submitNew = $false
    $script:adminNew  = $false
    $script:submitToken = ''
    $script:adminToken  = ''

    if ($DryRun) {
        Write-Host "  `$ 生成随机 submit.token / admin.token 到 $configDir" -ForegroundColor DarkGray
        return
    }
    if ((Test-Path $submitFile) -and (Get-Item $submitFile).Length -gt 0) {
        Write-Ok '保留已有 submit.token'
        $script:submitToken = (Get-Content $submitFile -Raw).Trim()
    } else {
        $script:submitToken = New-Token
        Set-Content -Path $submitFile -Value $script:submitToken -NoNewline -Encoding ascii
        $script:submitNew = $true
        # 只给管理员与 SYSTEM 读，本机用户组不给
        & icacls $submitFile /inheritance:r /grant:r "Administrators:(R)" "SYSTEM:(R)" | Out-Null
    }
    if ((Test-Path $adminFile) -and (Get-Item $adminFile).Length -gt 0) {
        Write-Ok '保留已有 admin.token'
        $script:adminToken = (Get-Content $adminFile -Raw).Trim()
    } else {
        $script:adminToken = New-Token
        Set-Content -Path $adminFile -Value $script:adminToken -NoNewline -Encoding ascii
        $script:adminNew = $true
        & icacls $adminFile /inheritance:r /grant:r "Administrators:(R)" "SYSTEM:(R)" | Out-Null
    }
}

# ---------------- 配置 ----------------
function Write-Config {
    if (Test-Path $configPath) {
        Write-Ok "保留已有配置 $configPath（未覆盖）"
        return
    }
    Write-Step "生成 $configPath"
    $clientMods = @(
        'angelica','archaicfix','betterfps','betterloadingscreen','controlling','dynamiclights',
        'euphoriapatcher','fpsreducer','gibblestacksize','inventorytweaks','itemphysic','journeymap',
        'lwjgl3ify','mousetweaks','nech','notfine','optifine','schematica','shadersmod',
        'tcnodetracker','unilib','xaero'
    )
    $cfg = [ordered]@{
        _comment      = "由 scripts/install-server.ps1 生成于 $(Get-Date -Format o)。改完重启计划任务/服务生效。"
        repo_root     = $RepoRoot
        state_file    = (Join-Path $dataDir 'state.json')
        snapshot_dir  = (Join-Path $dataDir 'snapshots')
        snapshot_keep = 20
        listen        = [ordered]@{ host = $HostName; port = $Port }
        submit_token  = ''
        submit_token_file = (Join-Path $configDir 'submit.token')
        log_file      = ''
        pack          = [ordered]@{ name = $PackName; mcVersion = '1.7.10'; loader = 'forge'; loaderVersion = '14.23.5.2847'; notes = '' }
        dirs          = @(
            [ordered]@{ path = 'mods'; tier = 'authoritative'; owner = 'both'; mode = 'mirror'; exclude = @('**/*.disabled') }
            [ordered]@{ path = 'config'; tier = 'authoritative'; owner = 'both'; mode = 'mirror'; exclude = @() }
            [ordered]@{ path = 'resourcepacks'; tier = 'authoritative'; owner = 'both'; mode = 'mirror'; exclude = @() }
            [ordered]@{ path = 'scripts'; tier = 'authoritative'; owner = 'both'; mode = 'mirror'; exclude = @() }
            [ordered]@{ path = 'journeymap'; tier = 'union'; owner = 'client'; mode = 'union'; exclude = @(); perAccount = $true }
            [ordered]@{ path = 'schematics'; tier = 'union'; owner = 'client'; mode = 'union'; exclude = @(); perAccount = $true }
            [ordered]@{ path = 'options.txt'; tier = 'union'; owner = 'client'; mode = 'line-union'; linePrefix = 'key_'; perAccount = $true }
        )
        admin         = [ordered]@{
            enabled              = $true
            token                = ''
            token_file           = (Join-Path $configDir 'admin.token')
            data_dir             = (Join-Path $dataDir 'admin')
            config_dirs          = @('config')
            web_dist             = $webDist
            client_only_mods     = $clientMods
            login_max_attempts   = 10
            login_window_seconds = 300
            session_days         = 30
            trust_proxy          = $false
        }
        mcs           = [ordered]@{
            baseUrl = 'http://127.0.0.1:23333'; apiKey = ''; daemonId = ''; instanceUuid = ''
            instanceModsDir = ''; instanceConfigDir = ''
            keepFiles = @('forge-1.7.10-10.13.4.1614-1.7.10-universal.jar')
        }
    }
    if ($DryRun) {
        Write-Host "  `$ 写入 config.json（$(($cfg | ConvertTo-Json -Depth 10).Length) 字节）" -ForegroundColor DarkGray
        return
    }
    $cfg | ConvertTo-Json -Depth 10 | Set-Content -Path $configPath -Encoding utf8
    # 立即回读校验，避免生成坏 JSON 让服务反复重启
    $null = Get-Content $configPath -Raw | ConvertFrom-Json
    Write-Ok '配置已生成并通过 JSON 校验'
}

# ---------------- 注册自启 ----------------
function Register-Runner {
    $nodeExe = (Get-Command node).Source
    $argsLine = "`"$(Join-Path $serverDist 'server.js')`" --config `"$configPath`""
    $workDir = Join-Path $appDir 'packages\server'

    if ($Mode -eq 'Nssm') {
        Write-Step "用 nssm 注册服务 $ServiceName"
        if ($DryRun) {
            Write-Host "  `$ $NssmPath install $ServiceName `"$nodeExe`" $argsLine" -ForegroundColor DarkGray
            Write-Host "  `$ $NssmPath set $ServiceName AppDirectory `"$workDir`"" -ForegroundColor DarkGray
            return
        }
        & $NssmPath stop $ServiceName 2>$null | Out-Null
        & $NssmPath remove $ServiceName confirm 2>$null | Out-Null
        & $NssmPath install $ServiceName $nodeExe $argsLine | Out-Null
        & $NssmPath set $ServiceName AppDirectory $workDir | Out-Null
        & $NssmPath set $ServiceName Start SERVICE_AUTO_START | Out-Null
        & $NssmPath set $ServiceName AppStdout (Join-Path $dataDir 'stdout.log') | Out-Null
        & $NssmPath set $ServiceName AppStderr (Join-Path $dataDir 'stderr.log') | Out-Null
        & $NssmPath set $ServiceName AppRotateFiles 1 | Out-Null
        & $NssmPath set $ServiceName AppExit Default Restart | Out-Null
        & $NssmPath set $ServiceName AppRestartDelay 5000 | Out-Null
        & $NssmPath start $ServiceName | Out-Null
        Write-Ok "服务已注册并启动：Get-Service $ServiceName"
        return
    }

    # 计划任务：开机启动 + 以 SYSTEM 身份运行 + 失败重启
    Write-Step "注册计划任务 $TaskName"
    $action = New-ScheduledTaskAction -Execute $nodeExe -Argument $argsLine -WorkingDirectory $workDir
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
        -ExecutionTimeLimit (New-TimeSpan -Days 0) -MultipleInstances IgnoreNew
    if ($DryRun) {
        Write-Host "  `$ Register-ScheduledTask -TaskName $TaskName -Action `"$nodeExe $argsLine`" -Trigger AtStartup -User SYSTEM" -ForegroundColor DarkGray
        return
    }
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Write-Warn "计划任务 $TaskName 已存在，先删除再重建"
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    }
    $null = Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
        -Principal $principal -Settings $settings -Description 'MC-Sync-Server 整合包同步服务端'
    Start-ScheduledTask -TaskName $TaskName
    Write-Ok "计划任务已注册并启动：Get-ScheduledTask -TaskName $TaskName"
}

function Test-Health {
    if ($DryRun) { return }
    $url = "http://127.0.0.1:$Port/health"
    for ($i = 0; $i -lt 10; $i++) {
        try {
            $r = Invoke-RestMethod -Uri $url -TimeoutSec 2 -ErrorAction Stop
            if ($r.ok) { Write-Ok "健康检查通过：$url"; return }
        } catch { }
        Start-Sleep -Seconds 1
    }
    Write-Warn "健康检查失败：$url（若 HostName 不是本机回环请手动验证；日志在 $dataDir）"
}

# ---------------- 主流程 ----------------
Write-Step "仓库目录 $root"
if ($DryRun) { Write-Warn 'DRY-RUN 模式：不做任何实际修改' }
Test-Prereq

Ensure-Dir $appDir
Ensure-Dir $configDir
Ensure-Dir $dataDir
Ensure-Dir $RepoRoot
Ensure-Dir (Join-Path $dataDir 'snapshots')
Ensure-Dir (Join-Path $dataDir 'admin')

Build-Artifacts
Install-Files
Ensure-Tokens
Write-Config
Register-Runner
Test-Health

Write-Host ''
Write-Host '================ MC-Sync-Server 安装完成 ================' -ForegroundColor Green
Write-Host ''
Write-Host "  程序目录 : $appDir"
Write-Host "  配置     : $configPath"
Write-Host "  数据     : $dataDir"
Write-Host "  文件柜   : $RepoRoot"
Write-Host "  访问地址 : http://$HostName`:$Port/"
Write-Host ''
Write-Host '  口令（只显示这一次，请立即保存到密码管理器）' -ForegroundColor Yellow
if ($DryRun) {
    Write-Host '    submit.token : <dry-run>'
    Write-Host '    admin.token  : <dry-run>'
} else {
    if ($script:submitNew) { Write-Host "    submit.token : $($script:submitToken)   (新生成)" }
    else { Write-Host "    submit.token : (沿用已有文件 $configDir\submit.token，未打印)" }
    if ($script:adminNew) { Write-Host "    admin.token  : $($script:adminToken)   (新生成)" }
    else { Write-Host "    admin.token  : (沿用已有文件 $configDir\admin.token，未打印)" }
    Write-Host "    重置口令： Remove-Item $configDir\admin.token; Restart-ScheduledTask -TaskName $TaskName"
}
Write-Host ''
if ($Mode -eq 'Task') {
    Write-Host '  常用命令：'
    Write-Host "    Get-ScheduledTask -TaskName $TaskName | Format-List"
    Write-Host "    Start-ScheduledTask -TaskName $TaskName"
    Write-Host "    Stop-ScheduledTask  -TaskName $TaskName"
    Write-Host "    Get-Content $dataDir\stderr.log -Tail 50 -Wait"
} else {
    Write-Host '  常用命令：'
    Write-Host "    Get-Service $ServiceName"
    Write-Host "    Restart-Service $ServiceName"
    Write-Host "    Get-Content $dataDir\stderr.log -Tail 50 -Wait"
}
Write-Host ''
