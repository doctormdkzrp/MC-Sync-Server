#Requires -Version 5.1
<#
.SYNOPSIS
    本地开发：同时启动 server（tsx watch）与 web（vite），Ctrl+C 一起退出。

.DESCRIPTION
    仓库根没有 package.json（packages/server 与 packages/web 各自独立），
    本脚本用 npm --prefix 分别调用子包脚本。

    没有 deploy/config/config.json 时会生成一份临时开发配置到 .dev-tmp\，
    退出时自动清理。

.PARAMETER ServerPort
    后端端口，默认 38080。

.PARAMETER WebPort
    前端端口，默认 5173。

.PARAMETER NoInstall
    跳过依赖安装（node_modules 缺失时默认会自动 npm install）。

.PARAMETER Help
    显示帮助后退出。

.EXAMPLE
    pwsh -File scripts/dev.ps1
    pwsh -File scripts/dev.ps1 -ServerPort 38081 -WebPort 5174
#>
[CmdletBinding()]
param(
    [switch]$Help,
    [int]$ServerPort = 38080,
    [int]$WebPort = 5173,
    [switch]$NoInstall
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($Help) {
    @'
MC-Sync-Server 本地开发启动脚本（Windows）

用法：
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\dev.ps1 [选项]

选项：
  -Help                 显示本帮助后退出
  -ServerPort <端口>    后端端口，默认 38080
  -WebPort <端口>       前端端口，默认 5173
  -NoInstall            跳过依赖安装（node_modules 缺失时默认自动安装）

行为：
  * 同时启动 packages/server（tsx watch）与 packages/web（vite），Ctrl+C 一起退出。
  * 仓库根没有 package.json，脚本用 npm --prefix 分别调子包。
  * 已有 deploy\config\config.json 就用它；否则生成临时配置到 .dev-tmp\，退出时自动清理。
  * 前端 vite 只代理 /api，其它路径（/health、/manifest）请直接访问后端端口。

示例：
  powershell -NoProfile -File scripts\dev.ps1
  powershell -NoProfile -File scripts\dev.ps1 -ServerPort 38081 -WebPort 5174
'@ | Write-Host
    exit 0
}

$root = Split-Path -Parent $PSScriptRoot
$serverDir = Join-Path $root 'packages\server'
$webDir    = Join-Path $root 'packages\web'
# 临时开发配置放 deploy\.dev-tmp：deploy\.gitignore 已忽略，不会污染 git status
$tmpDir    = Join-Path $root 'deploy\.dev-tmp'

function Write-Step([string]$Message) { Write-Host "[dev] $Message" -ForegroundColor Cyan }

function Invoke-Npm {
    param([string[]]$NpmArgs)
    & npm @NpmArgs
    if ($LASTEXITCODE -ne 0) { throw "npm $($NpmArgs -join ' ') 失败（退出码 $LASTEXITCODE）" }
}

function Ensure-Deps {
    param([string]$Dir, [string]$Name)
    if ((Test-Path (Join-Path $Dir 'node_modules')) -or $NoInstall) { return }
    Write-Step "安装 $Name 依赖"
    $lock = Join-Path $Dir 'package-lock.json'
    if (Test-Path $lock) {
        Invoke-Npm @('--prefix', $Dir, 'ci', '--no-audit', '--no-fund')
    } else {
        Invoke-Npm @('--prefix', $Dir, 'install', '--no-audit', '--no-fund')
    }
}

function New-DevConfig {
    $existing = Join-Path $root 'deploy\config\config.json'
    if (Test-Path $existing) {
        Write-Step "使用已有配置 deploy\config\config.json"
        return $existing
    }
    $null = New-Item -ItemType Directory -Force -Path $tmpDir
    $repo = Join-Path $tmpDir 'repo'
    $null = New-Item -ItemType Directory -Force -Path (Join-Path $repo 'mods'), (Join-Path $repo 'config')

    $cfg = [ordered]@{
        _comment    = 'scripts/dev.ps1 临时生成的开发配置，进程退出后自动删除。'
        repo_root   = $repo
        state_file  = (Join-Path $tmpDir 'state.json')
        snapshot_dir = (Join-Path $tmpDir 'snapshots')
        snapshot_keep = 3
        listen      = [ordered]@{ host = '127.0.0.1'; port = $ServerPort }
        submit_token = 'dev-token'
        log_file    = ''
        pack        = [ordered]@{ name = 'dev pack'; mcVersion = '1.7.10'; loader = 'forge'; loaderVersion = '14.23.5.2847'; notes = 'dev' }
        dirs        = @(
            [ordered]@{ path = 'mods';   tier = 'authoritative'; owner = 'both'; mode = 'mirror'; exclude = @() }
            [ordered]@{ path = 'config'; tier = 'authoritative'; owner = 'both'; mode = 'mirror'; exclude = @() }
        )
        admin       = [ordered]@{
            enabled              = $true
            token                = 'dev-admin'
            data_dir             = (Join-Path $tmpDir 'admin')
            config_dirs          = @('config')
            web_dist             = (Join-Path $webDir 'dist')
            client_only_mods     = @('angelica', 'mousetweaks', 'schematica')
            login_max_attempts   = 10
            login_window_seconds = 300
            session_days         = 30
            trust_proxy          = $false
        }
        mcs         = [ordered]@{
            baseUrl = 'http://127.0.0.1:23333'; apiKey = ''; daemonId = ''; instanceUuid = ''
            instanceModsDir = ''; instanceConfigDir = ''; keepFiles = @()
        }
    }
    $path = Join-Path $tmpDir 'config.json'
    $cfg | ConvertTo-Json -Depth 10 | Set-Content -Path $path -Encoding utf8
    Write-Step "生成临时配置 .dev-tmp\config.json（repo=.dev-tmp\repo）"
    return $path
}

$script:serverProc = $null
$script:webProc = $null

function Stop-Dev {
    # npm.cmd 会再套 cmd.exe → node → tsx/vite，只 Stop-Process 父进程会留下孙进程，
    # 端口一直被占。用 taskkill /T 整棵树收掉。
    foreach ($p in @($script:serverProc, $script:webProc)) {
        if ($null -ne $p) {
            try {
                if (-not $p.HasExited) {
                    & taskkill /PID $p.Id /T /F 2>&1 | Out-Null
                }
            } catch { }
        }
    }
    # npm 的孙进程在 Windows 上可能已脱离进程树，按命令行兜底清理本次 dev 的残留
    try {
        Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -and ($_.CommandLine -match [regex]::Escape($tmpDir) -or $_.CommandLine -match "strictPort") } |
            ForEach-Object { & taskkill /PID $_.ProcessId /T /F 2>&1 | Out-Null }
    } catch { }
    if (Test-Path $tmpDir) { Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue }
    Write-Step '已停止；临时目录 .dev-tmp 已清理'
}

try {
    Set-Location $root
    Ensure-Deps -Dir $serverDir -Name 'server'
    Ensure-Deps -Dir $webDir    -Name 'web'
    $devConfig = New-DevConfig

    Write-Step "后端 → http://127.0.0.1:$ServerPort   前端 → http://127.0.0.1:$WebPort"
    Write-Step 'Ctrl+C 同时退出'

    # Start-Process 不按 PATHEXT 补全，Windows 上必须显式用 npm.cmd
    $npmCmd = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
    if (-not $npmCmd) { $npmCmd = (Get-Command npm -ErrorAction SilentlyContinue).Source }
    if (-not $npmCmd) { throw '找不到 npm，请确认已安装 Node.js >= 20 且在 PATH 上' }

    # 注：这里用 Start-Process 而不是后台 Job，便于把子进程的 stdout/stderr 直接接到当前控制台
    $serverProc = Start-Process -FilePath $npmCmd `
        -ArgumentList @('--prefix', $serverDir, 'run', 'dev', '--', '--config', $devConfig) `
        -NoNewWindow -PassThru
    $script:serverProc = $serverProc

    $webProc = Start-Process -FilePath $npmCmd `
        -ArgumentList @('--prefix', $webDir, 'run', 'dev', '--', '--port', $WebPort, '--strictPort') `
        -NoNewWindow -PassThru
    $script:webProc = $webProc

    # 任一退出即收尾
    while ($true) {
        if ($serverProc.HasExited) { Write-Step "后端退出（code=$($serverProc.ExitCode)）"; break }
        if ($webProc.HasExited)    { Write-Step "前端退出（code=$($webProc.ExitCode)）"; break }
        Start-Sleep -Milliseconds 400
    }
} finally {
    Stop-Dev
}
