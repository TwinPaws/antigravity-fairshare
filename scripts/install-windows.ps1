#Requires -Version 5.1
<#
.SYNOPSIS
  Antigravity 家庭组额度监控 — Windows 一键静默安装脚本
.DESCRIPTION
  1. 校验 Node.js >= 22.5（支持内置 node:sqlite）。
  2. 若尚未配置 collector\config.json 且未通过参数传入 Token，则自动启动交互式配置向导：
     - 自动扫描本机 usage-monitor 账本中的 Gmail 账号列表，回车/输入序号即可选择；
     - 引导粘贴管理员提供的个人 Token 与自定义设备名（默认本机主机名）；
     - 自动生成 collector\config.json。
  3. 生成无黑框闪烁的 VBScript 启动器（由 wscript.exe //B 后台调用），
     并注册每 10 分钟执行一次的 Windows 计划任务（支持电池供电运行与休眠唤醒补跑）。
  4. 运行 agy-family-doctor.mjs 环境自检，并立即执行首次历史回填与实时快照上报。
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1 -Endpoint "https://quota.your-domain.com" -Token "YOUR_TOKEN" -Accounts "you@gmail.com" -DeviceLabel "Office-Win"
#>

[CmdletBinding()]
param(
  [string]$CollectorDir = "",
  [string]$ConfigPath = "",
  [string]$Endpoint = "",
  [string]$Token = "",
  [string]$Accounts = "",
  [string]$DeviceLabel = "",
  [string]$TrackingStartAt = "2026-12-10T00:00:00+08:00",
  [int]$IntervalMinutes = 10,
  [int]$JitterSeconds = 30,
  [string]$TaskName = "AgyFamilyQuotaMonitor",
  [int]$BackfillDays = 30,
  [switch]$AutoUpdate,
  [string]$AutoUpdateRepo = "",
  [switch]$SkipBackfill,
  [switch]$SkipDoctor,
  [switch]$PauseOnExit
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

try {
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [Console]::InputEncoding  = $utf8NoBom
  [Console]::OutputEncoding = $utf8NoBom
} catch {
  # Ignore when stdin/stdout is redirected (non-interactive)
}

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Ignore on newer .NET runtimes
}

function Write-Banner {
  Write-Host ""
  Write-Host "============================================================" -ForegroundColor Cyan
  Write-Host "   Antigravity 家庭组额度监控 — Windows 一键静默安装向导" -ForegroundColor Cyan
  Write-Host "============================================================" -ForegroundColor Cyan
  Write-Host ""
}

function Write-Info([string]$Msg) { Write-Host "[INFO] $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg)   { Write-Host "[ OK ] $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "[WARN] $Msg" -ForegroundColor Yellow }
function Write-Err([string]$Msg)  { Write-Host "[ERR ] $Msg" -ForegroundColor Red }

function Wait-IfPaused {
  if ($PauseOnExit) {
    Write-Host ""
    try {
      [void](Read-Host "按回车键 (Enter) 关闭此窗口")
    } catch {
      # Non-interactive stream
    }
  }
}

function Assert-NodeVersion {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    Write-Err "未检测到 Node.js！"
    Write-Host ""
    Write-Host "本工具需要 Node.js >= 22.5 LTS（内置 SQLite 支持，无需安装其他依赖）。" -ForegroundColor Yellow
    Write-Host "请前往官网下载并安装 LTS 版本（一路点下一步即可），安装完成后重新双击本脚本：" -ForegroundColor Yellow
    Write-Host "  https://nodejs.org/" -ForegroundColor White
    throw "未找到 Node.js，请安装 Node.js >= 22.5 LTS 后重试。"
  }
  $nodeExe = $nodeCmd.Source
  $rawVer = (& $nodeExe -v).Trim()
  if ($rawVer -notmatch '^v(\d+)\.(\d+)\.(\d+)') {
    throw "无法解析 Node.js 版本号: $rawVer"
  }
  $major = [int]$Matches[1]
  $minor = [int]$Matches[2]
  if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 5)) {
    Write-Err "当前 Node.js 版本为 $rawVer，版本过低。"
    Write-Host "请前往 https://nodejs.org/ 升级至 Node.js >= 22.5 LTS 后重试。" -ForegroundColor Yellow
    throw "Node.js 版本需要 >= v22.5.0（当前为 $rawVer）。"
  }
  Write-Ok "检测到 Node.js $rawVer ($nodeExe)"
  return $nodeExe
}

function Escape-VbsString([string]$Value) {
  return $Value.Replace('"', '""')
}

function Discover-LocalAccounts([string]$NodeExe, [string]$DoctorScript) {
  $found = New-Object System.Collections.Generic.List[string]
  if (-not (Test-Path $DoctorScript)) {
    return $found.ToArray()
  }

  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  $rawOutput = $null
  try {
    $rawLines = & $NodeExe --no-warnings $DoctorScript --show-accounts --offline --json 2>$null
    if ($rawLines) {
      $rawOutput = ($rawLines -join "`n").Trim()
    }
  } catch {
    $rawOutput = $null
  } finally {
    $ErrorActionPreference = $prevEap
  }

  if ([string]::IsNullOrWhiteSpace($rawOutput)) {
    return $found.ToArray()
  }

  try {
    $jsonStart = $rawOutput.IndexOf('{')
    if ($jsonStart -gt 0) {
      $rawOutput = $rawOutput.Substring($jsonStart)
    }
    $report = $rawOutput | ConvertFrom-Json
    if ($report -and $report.checks) {
      $acctCheck = $report.checks | Where-Object { $_.id -eq 'accounts_match' } | Select-Object -First 1
      if ($acctCheck -and $acctCheck.details) {
        $candidates = New-Object System.Collections.Generic.List[string]
        if ($acctCheck.details.matched) {
          foreach ($a in @($acctCheck.details.matched)) {
            if ($a) { $candidates.Add([string]$a) }
          }
        }
        if ($acctCheck.details.ignoredLocalAccounts) {
          foreach ($a in @($acctCheck.details.ignoredLocalAccounts)) {
            if ($a) { $candidates.Add([string]$a) }
          }
        }
        $seen = @{}
        foreach ($item in ($candidates | Sort-Object)) {
          $norm = $item.Trim().ToLowerInvariant()
          if ($norm -and $norm.Contains('@') -and -not $seen.ContainsKey($norm)) {
            $seen[$norm] = $true
            $found.Add($norm)
          }
        }
      }
    }
  } catch {
    # Ignore parse failures and let user enter manually
  }

  return $found.ToArray()
}

function Write-CollectorConfigFile(
  [string]$Path,
  [string]$EndpointUrl,
  [string]$MemberToken,
  [string[]]$AllowedAccounts,
  [string]$Label,
  [string]$StartAt,
  [bool]$EnableAutoUpdate = $false,
  [string]$AutoUpdateRepoValue = ""
) {
  $acctArray = New-Object System.Collections.Generic.List[string]
  $seen = @{}
  foreach ($a in $AllowedAccounts) {
    $norm = ([string]$a).Trim().ToLowerInvariant()
    if ($norm -and -not $seen.ContainsKey($norm)) {
      $seen[$norm] = $true
      $acctArray.Add($norm)
    }
  }

  $trimmedRepo = if ([string]::IsNullOrWhiteSpace($AutoUpdateRepoValue)) { $null } else { $AutoUpdateRepoValue.Trim() }

  $cfgObj = [ordered]@{
    endpoint        = $EndpointUrl.TrimEnd('/')
    token           = $MemberToken.Trim()
    allowedAccounts = @($acctArray.ToArray())
    deviceLabel     = $Label.Trim()
    timezone        = "Asia/Shanghai"
    trackingStartAt = $StartAt
    syncDays        = 7
    source          = "auto"
    copyDb          = $false
    ephemeral       = $false
    proxy           = $null
    autoUpdate      = $EnableAutoUpdate
    autoUpdateRepo  = $trimmedRepo
  }

  $cfgDir = Split-Path -Parent $Path
  if ($cfgDir -and -not (Test-Path $cfgDir)) {
    New-Item -ItemType Directory -Path $cfgDir -Force | Out-Null
  }

  $cfgJson = $cfgObj | ConvertTo-Json -Depth 5
  [System.IO.File]::WriteAllText($Path, $cfgJson + "`n", (New-Object System.Text.UTF8Encoding($false)))
  Write-Ok "已生成配置文件: $Path"
}

function Test-ValidInstallerEndpoint([string]$Url) {
  if ([string]::IsNullOrWhiteSpace($Url)) { return $false }
  $trimmed = $Url.Trim()
  if ($trimmed -like "*example.com*") { return $false }
  if ($trimmed -match '[\s\x00-\x1f\x7f]') { return $false }
  if ($trimmed -match '^https://[^/\s@]+(?:/.*)?$') { return $true }
  if ($trimmed -match '^http://(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:/.*)?$') { return $true }
  return $false
}

function Probe-HealthReleaseRepo([string]$EndpointUrl) {
  if ([string]::IsNullOrWhiteSpace($EndpointUrl)) { return "" }
  try {
    $healthUrl = $EndpointUrl.TrimEnd('/') + "/api/v1/health"
    $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 5 -Headers @{ "User-Agent" = "agy-family-installer/1.4.1" }
    if ($health -and ($health.PSObject.Properties.Name -contains "release_download_url") -and $health.release_download_url) {
      $u = ([string]$health.release_download_url).Trim()
      if ($u -match '^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)(?:/|$)') {
        $repo = $Matches[1] -replace '\.git$', ''
        $parts = $repo -split '/'
        if ($parts.Length -eq 2 -and $parts[0] -notin @(".", "..") -and $parts[1] -notin @(".", "..") -and $repo -match '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') {
          return $repo
        }
      }
    }
  } catch {
    # Best-effort probe; silently ignore network/parse errors
  }
  return ""
}

function Invoke-InteractiveWizard(
  [string]$NodeExe,
  [string]$DoctorScript,
  [string]$DefaultEndpoint,
  [string]$PresetToken,
  [string]$PresetAccounts,
  [string]$PresetLabel,
  [bool]$PresetAutoUpdate = $false,
  [string]$PresetAutoUpdateRepo = ""
) {
  Write-Host ""
  Write-Host "------------------------------------------------------------" -ForegroundColor DarkCyan
  Write-Host " 未检测到 collector\config.json，启动交互式配置向导（约 30 秒）" -ForegroundColor White
  Write-Host "------------------------------------------------------------" -ForegroundColor DarkCyan

  # Step 1: Server Endpoint
  $finalEndpoint = $DefaultEndpoint.Trim().TrimEnd('/')
  if (-not (Test-ValidInstallerEndpoint $finalEndpoint)) {
    $finalEndpoint = ""
    Write-Host ""
    Write-Info "步骤 1/5：输入管理员提供的家庭看板服务地址"
    Write-Host "  （例如：https://quota.your-domain.com ，粘贴后直接回车；仅允许 https:// 或本机 loopback）" -ForegroundColor DarkGray
    while ($true) {
      $rawEp = (Read-Host "请输入看板地址").Trim().Trim('"').Trim("'")
      if ([string]::IsNullOrWhiteSpace($rawEp)) {
        Write-Warn "服务地址不能为空，请粘贴管理员发给你的看板地址。"
        continue
      }
      if ($rawEp -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]*://') {
        $rawEp = "https://$rawEp"
      }
      if (Test-ValidInstallerEndpoint $rawEp) {
        $finalEndpoint = $rawEp.TrimEnd('/')
        break
      }
      Write-Warn "请输入有效的 HTTPS 地址（如 https://quota.your-domain.com；非本机地址禁止使用明文 http:// 且不能使用 example.com）。"
    }
    Write-Ok "已设置服务端地址: $finalEndpoint"
  }

  # Step 2: Select or enter allowed family Gmail account(s)
  $selectedAccounts = New-Object System.Collections.Generic.List[string]
  if (-not [string]::IsNullOrWhiteSpace($PresetAccounts)) {
    foreach ($a in ($PresetAccounts -split '[,;\s]+')) {
      $norm = $a.Trim().ToLowerInvariant()
      if ($norm) { $selectedAccounts.Add($norm) }
    }
  } else {
    Write-Host ""
    Write-Info "步骤 2/5：正在自动扫描本机 usage-monitor 中的 Google 账号..."
    $detected = @(Discover-LocalAccounts -NodeExe $NodeExe -DoctorScript $DoctorScript)

    if ($detected.Count -gt 0) {
      Write-Ok "发现 $($detected.Count) 个本机账号（仅用于白名单过滤，原始邮箱绝不上传）："
      for ($i = 0; $i -lt $detected.Count; $i++) {
        Write-Host ("  [{0}] {1}" -f ($i + 1), $detected[$i]) -ForegroundColor Yellow
      }
      Write-Host ""
      while ($selectedAccounts.Count -eq 0) {
        $prompt = "请输入家庭组账号序号（直接回车默认选 [1]，多个用逗号分隔如 1,2，或直接输入邮箱）"
        $rawChoice = (Read-Host $prompt).Trim()
        if ([string]::IsNullOrWhiteSpace($rawChoice)) {
          $selectedAccounts.Add($detected[0])
          break
        }
        $parts = @($rawChoice -split '[,;\s]+' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        $invalid = $false
        $picked = New-Object System.Collections.Generic.List[string]
        foreach ($p in $parts) {
          if ($p -match '^\d+$') {
            $idx = [int]$p
            if ($idx -ge 1 -and $idx -le $detected.Count) {
              $picked.Add($detected[$idx - 1])
            } else {
              Write-Warn "序号 '$p' 超出范围（可选 1-$($detected.Count)），请重新输入。"
              $invalid = $true
              break
            }
          } elseif ($p.Contains('@')) {
            $picked.Add($p.ToLowerInvariant())
          } else {
            Write-Warn "无法识别 '$p'，请输入列表序号或完整 Gmail 邮箱。"
            $invalid = $true
            break
          }
        }
        if (-not $invalid -and $picked.Count -gt 0) {
          foreach ($x in $picked) { $selectedAccounts.Add($x) }
        }
      }
    } else {
      Write-Warn "暂未在本机 usage-monitor 账本中扫描到历史账号（可能尚未产生对话记录）。"
      while ($selectedAccounts.Count -eq 0) {
        $rawEmail = (Read-Host "请输入你的家庭组 Gmail 邮箱（多个用逗号分隔，例如 name@gmail.com）").Trim()
        $parts = @($rawEmail -split '[,;\s]+' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        $validParts = @($parts | Where-Object { $_.Contains('@') })
        if ($validParts.Count -gt 0) {
          foreach ($e in $validParts) { $selectedAccounts.Add($e.ToLowerInvariant()) }
        } else {
          Write-Warn "请输入有效的 Gmail 邮箱地址（需包含 @）。"
        }
      }
    }
    Write-Ok ("已选定家庭组白名单账号: " + ($selectedAccounts -join ", "))
  }

  # Step 2: Member Token
  $finalToken = $PresetToken.Trim()
  if ([string]::IsNullOrWhiteSpace($finalToken)) {
    Write-Host ""
    Write-Info "步骤 3/5：粘贴管理员发给你的个人采集 Token"
    Write-Host "  （提示：在 PowerShell 窗口中点击右键或按 Ctrl+V 即可粘贴）" -ForegroundColor DarkGray
    while ($true) {
      $rawToken = (Read-Host "请粘贴个人 Token").Trim().Trim('"').Trim("'")
      if ([string]::IsNullOrWhiteSpace($rawToken)) {
        Write-Warn "Token 不能为空，请重新粘贴。"
        continue
      }
      if ($rawToken -like "REPLACE_WITH*") {
        Write-Warn "检测到示例占位符，请粘贴管理员下发的真实个人 Token。"
        continue
      }
      $finalToken = $rawToken
      break
    }
    Write-Ok "已接收个人 Token（仅保存在本机 collector\config.json）"
  }

  # Step 3: Device Label
  $finalLabel = $PresetLabel.Trim()
  if ([string]::IsNullOrWhiteSpace($finalLabel)) {
    $defaultHost = if (-not [string]::IsNullOrWhiteSpace($env:COMPUTERNAME)) { $env:COMPUTERNAME } else { "Windows-PC" }
    Write-Host ""
    Write-Info "步骤 4/5：设置本机设备名称（看板展示用）"
    Write-Host "  （多设备提示：如同时在多台电脑使用，可输入如 '公司电脑' 或 '家里笔记本' 方便区分）" -ForegroundColor DarkGray
    $rawLabel = (Read-Host "请输入设备名称（直接回车默认: $defaultHost）").Trim()
    if ([string]::IsNullOrWhiteSpace($rawLabel)) {
      $finalLabel = $defaultHost
    } else {
      $finalLabel = $rawLabel
    }
    Write-Ok "设备名称: $finalLabel"
  }

  # Step 5: Silent Auto-Update setting
  $finalAutoUpdate = $false
  $finalAutoUpdateRepo = ""
  $detectedRepo = if ($null -eq $PresetAutoUpdateRepo) { "" } else { $PresetAutoUpdateRepo.Trim() }
  if ([string]::IsNullOrWhiteSpace($detectedRepo)) {
    $detectedRepo = Probe-HealthReleaseRepo -EndpointUrl $finalEndpoint
  }

  if ($PresetAutoUpdate) {
    $finalAutoUpdate = $true
    $finalAutoUpdateRepo = $detectedRepo
  } else {
    Write-Host ""
    Write-Info "步骤 5/5：后台静默自动更新设置（推荐开启）"
    Write-Host "  开启后，新版本经云端 SHA-256 校验通过将在后台自动静默升级（零弹窗）" -ForegroundColor DarkGray
    if (-not [string]::IsNullOrWhiteSpace($detectedRepo)) {
      Write-Host "  自动绑定官方仓库：$detectedRepo" -ForegroundColor DarkGray
    }
    $rawAu = Read-Host "是否开启后台静默自动更新？[Y/n]（直接按回车 = 开启）"
    $auAns = if ($null -eq $rawAu) { "" } else { ([string]$rawAu).Trim() }
    if ([string]::IsNullOrWhiteSpace($auAns) -or $auAns -match '^(?i)(y|yes)$') {
      $finalAutoUpdate = $true
      $finalAutoUpdateRepo = $detectedRepo
      if (-not [string]::IsNullOrWhiteSpace($finalAutoUpdateRepo)) {
        Write-Ok "已开启后台静默自动更新（绑定官方仓库: $finalAutoUpdateRepo）"
      } else {
        Write-Ok "已开启后台静默自动更新"
      }
    } else {
      $finalAutoUpdate = $false
      $finalAutoUpdateRepo = ""
      Write-Info "已关闭后台静默自动更新（后续随时可双击 Windows一键更新.bat 开启）"
    }
  }

  return [ordered]@{
    Endpoint       = $finalEndpoint
    Token          = $finalToken
    Accounts       = @($selectedAccounts.ToArray())
    DeviceLabel    = $finalLabel
    AutoUpdate     = $finalAutoUpdate
    AutoUpdateRepo = $finalAutoUpdateRepo
  }
}

$exitCode = 0

try {
  Write-Banner

  # 1. Resolve paths
  $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
  $repoRoot = (Resolve-Path (Join-Path $scriptDir "..")).Path
  if ([string]::IsNullOrWhiteSpace($CollectorDir)) {
    $CollectorDir = Join-Path $repoRoot "collector"
  } else {
    $CollectorDir = (Resolve-Path $CollectorDir).Path
  }

  $collectScript = Join-Path $CollectorDir "bin\agy-family-collect.mjs"
  $doctorScript  = Join-Path $CollectorDir "bin\agy-family-doctor.mjs"

  if (-not (Test-Path $collectScript)) {
    throw "未找到采集器入口文件: $collectScript（请确认已完整解压整个仓库 ZIP 包）"
  }

  if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
    $ConfigPath = Join-Path $CollectorDir "config.json"
  }

  # 2. Check Node >= 22.5
  $nodeExe = Assert-NodeVersion

  # 3. Ensure config.json exists (CLI params OR Interactive Wizard)
  if (-not (Test-Path $ConfigPath)) {
    $hasValidEndpoint = Test-ValidInstallerEndpoint $Endpoint
    if (-not [string]::IsNullOrWhiteSpace($Token) -and -not [string]::IsNullOrWhiteSpace($Accounts) -and $hasValidEndpoint) {
      $acctList = @($Accounts -split '[,;\s]+' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | ForEach-Object { $_.Trim().ToLowerInvariant() })
      $labelToUse = if (-not [string]::IsNullOrWhiteSpace($DeviceLabel)) {
        $DeviceLabel.Trim()
      } elseif (-not [string]::IsNullOrWhiteSpace($env:COMPUTERNAME)) {
        $env:COMPUTERNAME
      } else {
        "Windows-PC"
      }
      $nonInteractiveAu = [bool]$AutoUpdate
      $nonInteractiveRepo = ""
      if ($nonInteractiveAu) {
        $nonInteractiveRepo = $AutoUpdateRepo.Trim()
        if ([string]::IsNullOrWhiteSpace($nonInteractiveRepo)) {
          $nonInteractiveRepo = Probe-HealthReleaseRepo -EndpointUrl $Endpoint.Trim()
        }
      }
      Write-CollectorConfigFile `
        -Path $ConfigPath `
        -EndpointUrl $Endpoint.Trim() `
        -MemberToken $Token `
        -AllowedAccounts ([string[]]$acctList) `
        -Label $labelToUse `
        -StartAt $TrackingStartAt `
        -EnableAutoUpdate $nonInteractiveAu `
        -AutoUpdateRepoValue $nonInteractiveRepo
    } elseif ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
      $wizard = Invoke-InteractiveWizard `
        -NodeExe $nodeExe `
        -DoctorScript $doctorScript `
        -DefaultEndpoint $Endpoint `
        -PresetToken $Token `
        -PresetAccounts $Accounts `
        -PresetLabel $DeviceLabel `
        -PresetAutoUpdate ([bool]$AutoUpdate) `
        -PresetAutoUpdateRepo $AutoUpdateRepo

      Write-CollectorConfigFile `
        -Path $ConfigPath `
        -EndpointUrl $wizard.Endpoint `
        -MemberToken $wizard.Token `
        -AllowedAccounts ([string[]]$wizard.Accounts) `
        -Label $wizard.DeviceLabel `
        -StartAt $TrackingStartAt `
        -EnableAutoUpdate ([bool]$wizard.AutoUpdate) `
        -AutoUpdateRepoValue ([string]$wizard.AutoUpdateRepo)
    } else {
      if (-not $hasValidEndpoint) {
        throw "--endpoint is required in non-interactive mode (must be a valid https:// URL or http://localhost/127.0.0.1/[::1], and not example.com)."
      }
      throw "Non-interactive installation requires -Endpoint, -Token, and -Accounts (or an existing collector\config.json)."
    }
  } else {
    Write-Ok "已检测到现有配置文件: $ConfigPath"
  }

  $ConfigPath = (Resolve-Path $ConfigPath).Path
  $cfgContent = Get-Content -Path $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ([string]::IsNullOrWhiteSpace($cfgContent.token) -or $cfgContent.token -like "REPLACE_WITH*") {
    Write-Warn "配置文件中的 token 仍为占位符，计划任务会注册但实际同步将返回 401，请尽快填入真实成员令牌。"
  }

  # 4. Generate silent VBScript wrapper (invoked via wscript.exe //B -> ZERO CMD flash!)
  $runtimeDir = Join-Path $env:LOCALAPPDATA "AgyFamilyQuotaMonitor"
  if (-not (Test-Path $runtimeDir)) {
    New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
  }
  $vbsPath = Join-Path $runtimeDir "run-collector.vbs"

  $vbsNode   = Escape-VbsString $nodeExe
  $vbsScript = Escape-VbsString $collectScript
  $vbsConfig = Escape-VbsString $ConfigPath
  $vbsCwd    = Escape-VbsString $CollectorDir

  $vbsContent = @"
Option Explicit
Dim shell, cmd
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = "$vbsCwd"
cmd = """$vbsNode"" --no-warnings ""$vbsScript"" --once --config ""$vbsConfig"" --jitter $JitterSeconds"
' WindowStyle = 0 (vbHide), WaitOnReturn = False -> zero console flash
shell.Run cmd, 0, False
"@

  # UTF-16 LE BOM handles Chinese paths cleanly in VBScript
  [System.IO.File]::WriteAllText($vbsPath, $vbsContent, [System.Text.Encoding]::Unicode)
  Write-Ok "已生成静默启动器（无黑框闪烁）: $vbsPath"

  # 5. Register Windows Scheduled Task (every N minutes, battery-friendly, catch-up on wake)
  if ($IntervalMinutes -lt 1) { $IntervalMinutes = 10 }
  $wscriptExe = Join-Path $env:SystemRoot "System32\wscript.exe"
  $actionArgs = "//B //Nologo `"$vbsPath`""

  $action = New-ScheduledTaskAction -Execute $wscriptExe -Argument $actionArgs -WorkingDirectory $CollectorDir

  # Repeating trigger starting 1 minute from now, indefinitely (9999 days for broad Win10/11 compatibility)
  $startAt = (Get-Date).AddMinutes(1)
  $trigger = New-ScheduledTaskTrigger -Once -At $startAt -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes) -RepetitionDuration (New-TimeSpan -Days 9999)
  $logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 5)

  $settings.DisallowStartIfOnBatteries = $false
  $settings.StartWhenAvailable = $true

  $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

  try {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
      Write-Info "已替换旧的计划任务: $TaskName"
    }
  } catch {
    # Ignore lookup errors
  }

  Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger @($trigger, $logonTrigger) `
    -Settings $settings `
    -Principal $principal `
    -Description "Antigravity Family Quota Monitor silent collector (every ${IntervalMinutes}m)" | Out-Null

  Write-Ok "已注册计划任务 '$TaskName'（每 $IntervalMinutes 分钟静默运行，支持电池运行与唤醒补跑）"

  # 6. Run doctor self-check
  if (-not $SkipDoctor -and (Test-Path $doctorScript)) {
    Write-Host ""
    Write-Info "正在运行环境自检 (agy-family-doctor.mjs)..."
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      & $nodeExe --no-warnings $doctorScript --config $ConfigPath
      $docExit = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $prevEap
    }
    if ($docExit -ne 0) {
      Write-Warn "自检返回非零状态 ($docExit)，请根据上方输出核对配置或账号白名单。"
    }
  }

  # 7. Optional initial backfill from trackingStartAt (default 30d bounded by 2026-12-10)
  if (-not $SkipBackfill -and $cfgContent.token -and ($cfgContent.token -notlike "REPLACE_WITH*")) {
    Write-Host ""
    Write-Info "正在执行首次历史回填与实时快照上报 (--backfill $BackfillDays, --jitter 0)..."
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      & $nodeExe --no-warnings $collectScript --once --config $ConfigPath --backfill $BackfillDays --jitter 0
      $syncExit = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $prevEap
    }
    if ($syncExit -eq 0) {
      Write-Ok "首次历史回填与实时快照上报完成！"
    } else {
      Write-Warn "首次回填未成功（退出码 $syncExit），可稍后双击 Windows一键自检.bat 排查，或手动运行："
      Write-Host "  node `"$collectScript`" --once --backfill $BackfillDays --jitter 0" -ForegroundColor Yellow
    }
  }

  Write-Host ""
  Write-Host "============================================================" -ForegroundColor Green
  Write-Ok "Windows 静默监控安装完成！"
  Write-Host "  • 家庭看板地址: $($cfgContent.endpoint)" -ForegroundColor White
  Write-Host "  • 后台同步频率: 每 $IntervalMinutes 分钟自动静默同步（零黑框弹窗）" -ForegroundColor White
  Write-Host "  • 随时自检排查: 双击仓库根目录的 Windows一键自检.bat" -ForegroundColor White
  Write-Host "  • 如需卸载任务: 双击仓库根目录的 Windows一键卸载.bat" -ForegroundColor White
  Write-Host "============================================================" -ForegroundColor Green
} catch {
  Write-Host ""
  Write-Err $_.Exception.Message
  $exitCode = 1
} finally {
  Wait-IfPaused
}

exit $exitCode
