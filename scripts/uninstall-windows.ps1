#Requires -Version 5.1
<#
.SYNOPSIS
  Antigravity 家庭组额度监控 — Windows 卸载脚本
.DESCRIPTION
  移除 Windows 计划任务与本地静默 VBScript 启动器。
  默认保留 collector\config.json（如需一并删除请传入 -RemoveConfig），绝不触碰 usage-monitor 数据。
#>

[CmdletBinding()]
param(
  [string]$TaskName = "AgyFamilyQuotaMonitor",
  [switch]$RemoveConfig,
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
  Write-Host "   Antigravity 家庭组额度监控 — Windows 一键卸载" -ForegroundColor Cyan
  Write-Host "============================================================" -ForegroundColor Cyan
  Write-Host ""

  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Ok "已移除计划任务: $TaskName"
  } else {
    Write-Info "未发现计划任务: $TaskName（可能已卸载）"
  }

  $runtimeDir = Join-Path $env:LOCALAPPDATA "AgyFamilyQuotaMonitor"
  if (Test-Path $runtimeDir) {
    Remove-Item -Path $runtimeDir -Recurse -Force
    Write-Ok "已清理静默启动器目录: $runtimeDir"
  } else {
    Write-Info "未发现静默启动器目录（已清理）"
  }

  $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
  $repoRoot = (Resolve-Path (Join-Path $scriptDir "..")).Path
  $cfgPath = Join-Path $repoRoot "collector\config.json"

  if ($RemoveConfig) {
    if (Test-Path $cfgPath) {
      Remove-Item -Path $cfgPath -Force
      Write-Ok "已删除配置文件: $cfgPath"
    }
  } else {
    Write-Info "已保留 collector\config.json（方便以后重装；如需一并删除请加参数 -RemoveConfig 或手动删除）。"
  }

  Write-Host ""
  Write-Ok "Windows 卸载完成（未触碰任何 Antigravity 或 usage-monitor 本地数据）。"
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
