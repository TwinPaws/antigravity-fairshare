#Requires -Version 5.1
<#
.SYNOPSIS
  Antigravity 家庭组额度监控 — Windows 一键环境自检脚本
.DESCRIPTION
  只读检测 Node.js 版本、usage-monitor 账本、本机账号白名单、代理与云端连通性、
  Dry-Run PII 安全校验以及 Windows 计划任务运行状态。绝不修改任何系统任务或账本数据。
#>

[CmdletBinding()]
param(
  [string]$ConfigPath = "",
  [string]$TaskName = "AgyFamilyQuotaMonitor",
  [switch]$Offline,
  [switch]$HideAccounts,
  [switch]$PauseOnExit
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

try {
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [Console]::InputEncoding  = $utf8NoBom
  [Console]::OutputEncoding = $utf8NoBom
} catch {
  # Ignore when stdin/stdout is redirected
}

function Write-Info([string]$Msg) { Write-Host "[INFO] $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg)   { Write-Host "[ OK ] $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "[WARN] $Msg" -ForegroundColor Yellow }
function Write-Err([string]$Msg)  { Write-Host "[ERR ] $Msg" -ForegroundColor Red }

$exitCode = 0

try {
  Write-Host ""
  Write-Host "============================================================" -ForegroundColor Cyan
  Write-Host "   Antigravity 家庭组额度监控 — Windows 一键自检（只读）" -ForegroundColor Cyan
  Write-Host "============================================================" -ForegroundColor Cyan
  Write-Host ""

  $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
  $repoRoot  = (Resolve-Path (Join-Path $scriptDir "..")).Path
  $collectorDir = Join-Path $repoRoot "collector"
  $doctorScript = Join-Path $collectorDir "bin\agy-family-doctor.mjs"

  if (-not (Test-Path $doctorScript)) {
    throw "未找到自检脚本: $doctorScript"
  }

  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    Write-Err "未检测到 Node.js！请先前往 https://nodejs.org/ 安装 Node.js >= 22.5 LTS。"
    throw "未找到 Node.js。"
  }
  $nodeExe = $nodeCmd.Source
  $nodeVer = (& $nodeExe -v).Trim()
  Write-Ok "Node.js: $nodeVer ($nodeExe)"

  # Check Scheduled Task status (read-only)
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task) {
    $taskInfo = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
    $lastRun = if ($taskInfo -and $taskInfo.LastRunTime -and $taskInfo.LastRunTime.Year -gt 2000) {
      $taskInfo.LastRunTime.ToString("yyyy-MM-dd HH:mm:ss")
    } else {
      "尚未运行"
    }
    $nextRun = if ($taskInfo -and $taskInfo.NextRunTime -and $taskInfo.NextRunTime.Year -gt 2000) {
      $taskInfo.NextRunTime.ToString("yyyy-MM-dd HH:mm:ss")
    } else {
      "等待触发"
    }
    Write-Ok "计划任务 '$TaskName': 状态=$($task.State) | 上次运行=$lastRun | 下次运行=$nextRun"
  } else {
    Write-Warn "计划任务 '$TaskName' 尚未注册（如需开启自动后台同步，请双击 Windows一键安装.bat）。"
  }

  Write-Host ""
  Write-Info "正在运行采集器自检与隐私安全 (PII Guard) 演练..."
  Write-Host ""

  $doctorArgs = New-Object System.Collections.Generic.List[string]
  $doctorArgs.Add("--no-warnings")
  $doctorArgs.Add($doctorScript)

  if (-not [string]::IsNullOrWhiteSpace($ConfigPath)) {
    $doctorArgs.Add("--config")
    $doctorArgs.Add($ConfigPath)
  } else {
    $defaultCfg = Join-Path $collectorDir "config.json"
    if (Test-Path $defaultCfg) {
      $doctorArgs.Add("--config")
      $doctorArgs.Add($defaultCfg)
    } else {
      Write-Warn "尚未找到 collector\config.json，以下为无配置文件预览结果："
    }
  }

  if (-not $HideAccounts) {
    $doctorArgs.Add("--show-accounts")
  }
  if ($Offline) {
    $doctorArgs.Add("--offline")
  }

  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $nodeExe @doctorArgs
    $docExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }

  Write-Host ""
  if ($docExit -eq 0) {
    Write-Ok "全部自检项通过！如需查看完整待上报 JSON 明细（不联网），可运行："
    Write-Host "  node collector\bin\agy-family-collect.mjs --once --dry-run --json" -ForegroundColor DarkGray
  } else {
    Write-Warn "自检存在需要关注的项（退出码 $docExit），请参考上方 [WARN] / [FAIL] 提示。"
    $exitCode = $docExit
  }
} catch {
  Write-Host ""
  Write-Err $_.Exception.Message
  $exitCode = 1
} finally {
  if ($PauseOnExit) {
    Write-Host ""
    try {
      [void](Read-Host "按回车键 (Enter) 关闭此窗口")
    } catch {
      # Non-interactive stream
    }
  }
}

exit $exitCode
