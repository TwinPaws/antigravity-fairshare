#Requires -Version 5.1
<#
.SYNOPSIS
  Antigravity 家庭组额度监控 — Windows 一键更新脚本
.DESCRIPTION
  自动检查云端最新采集器版本并完成原地升级：
  - 若当前目录为 Git 克隆仓库，优先使用 git pull --ff-only 安全更新；
  - 若当前目录为 Release 压缩包解压安装，自动从云端配置的 Release 链接或手动指定的
    ZIP / GitHub Releases 地址下载并覆盖程序代码，严格保留 collector\config.json 与
    collector\state.json 不受任何影响。
  更新完成后自动运行一次自检与快速同步，使网页看板立即显示最新版本号。
#>

[CmdletBinding()]
param(
  [string]$ConfigPath = "",
  [string]$Endpoint = "",
  [string]$ZipUrl = "",
  [string]$ExpectedSha256 = "",
  [string]$AllowedRepo = "",
  [switch]$Force,
  [switch]$CheckOnly,
  [switch]$SkipSync,
  [switch]$NonInteractive,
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

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Ignore on newer .NET runtimes
}

function Write-Info([string]$Msg) { Write-Host "[INFO] $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg)   { Write-Host "[ OK ] $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "[WARN] $Msg" -ForegroundColor Yellow }
function Write-Err([string]$Msg)  { Write-Host "[ERR ] $Msg" -ForegroundColor Red }

function Parse-SemVer([string]$Raw) {
  if ([string]::IsNullOrWhiteSpace($Raw)) { return $null }
  $clean = $Raw.Trim() -replace '^[vV]', ''
  if ($clean -match '^(\d+)\.(\d+)\.(\d+)') {
    return @([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
  }
  return $null
}

function Compare-SemVer([string]$A, [string]$B) {
  $va = Parse-SemVer $A
  $vb = Parse-SemVer $B
  if ($null -eq $va -or $null -eq $vb) { return $null }
  for ($i = 0; $i -lt 3; $i++) {
    if ($va[$i] -lt $vb[$i]) { return -1 }
    if ($va[$i] -gt $vb[$i]) { return 1 }
  }
  return 0
}

function Normalize-Sha256([string]$Raw) {
  if ([string]::IsNullOrWhiteSpace($Raw)) { return "" }
  $clean = $Raw.Trim() -replace '^(?i)sha256:', ''
  $clean = $clean.Trim().ToLowerInvariant()
  if ($clean -match '^[0-9a-f]{64}$') {
    return $clean
  }
  return $null
}

function Get-FileSha256Hex([string]$FilePath) {
  $sha256 = [System.Security.Cryptography.SHA256]::Create()
  try {
    $stream = [System.IO.File]::OpenRead($FilePath)
    try {
      $hashBytes = $sha256.ComputeHash($stream)
      return ([System.BitConverter]::ToString($hashBytes) -replace '-', '').ToLowerInvariant()
    } finally {
      $stream.Dispose()
    }
  } finally {
    $sha256.Dispose()
  }
}

function Test-SafeHttpsUrl([string]$Url) {
  if ([string]::IsNullOrWhiteSpace($Url)) { return $false }
  $trimmed = $Url.Trim()
  if ($trimmed -notmatch '^https://') { return $false }
  if ($trimmed -match '[\s\x00-\x1f\x7f]') { return $false }
  try {
    $uri = [System.Uri]$trimmed
    if ($uri.Scheme -ne 'https' -or [string]::IsNullOrWhiteSpace($uri.Host)) { return $false }
    if (-not [string]::IsNullOrEmpty($uri.UserInfo)) { return $false }
    return $true
  } catch {
    return $false
  }
}

function Assert-SafeHttpsUrl([string]$Url, [string]$Label) {
  if (-not (Test-SafeHttpsUrl $Url)) {
    throw "$Label 必须为有效的 https:// 地址且不能包含用户名/密码（userinfo）: $Url"
  }
}

function Test-SafeEndpointUrl([string]$Url) {
  if (Test-SafeHttpsUrl $Url) { return $true }
  if ([string]::IsNullOrWhiteSpace($Url)) { return $false }
  $trimmed = $Url.Trim()
  if ($trimmed -notmatch '^http://') { return $false }
  if ($trimmed -match '[\s\x00-\x1f\x7f]') { return $false }
  try {
    $uri = [System.Uri]$trimmed
    if ($uri.Scheme -ne 'http' -or -not [string]::IsNullOrEmpty($uri.UserInfo)) { return $false }
    $h = $uri.Host.ToLowerInvariant()
    return ($h -eq 'localhost' -or $h -eq '127.0.0.1' -or $h -eq '::1' -or $h -eq '[::1]')
  } catch {
    return $false
  }
}

function Read-LocalVersion([string]$CollectorDir) {
  $pkgPath = Join-Path $CollectorDir "package.json"
  if (-not (Test-Path $pkgPath)) { return "0.0.0" }
  try {
    $pkg = Get-Content -Path $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($pkg -and $pkg.version) { return ([string]$pkg.version).Trim() }
  } catch {
    # fall through
  }
  return "0.0.0"
}

function Resolve-ReleaseZipUrl([string]$InputUrl, [hashtable]$ProxyParams) {
  $u = $InputUrl.Trim()
  if (-not $u) { return $null }
  Assert-SafeHttpsUrl $u "更新链接"

  # Direct .zip URL (including query params)
  if ($u -match '\.zip(\?.*)?$') {
    return $u
  }

  # GitHub repository or release page -> resolve via GitHub Releases API
  $apiUrl = $null
  if ($u -match '^https://github\.com/([^/@]+)/([^/@]+)/releases/tag/([^/?#]+)') {
    $owner = $Matches[1]
    $repo  = $Matches[2] -replace '\.git$', ''
    $tag   = $Matches[3]
    $apiUrl = "https://api.github.com/repos/$owner/$repo/releases/tags/$tag"
  } elseif ($u -match '^https://github\.com/([^/@]+)/([^/@]+)(?:/releases(?:/latest)?)?/?(?:\?.*)?$') {
    $owner = $Matches[1]
    $repo  = $Matches[2] -replace '\.git$', ''
    $apiUrl = "https://api.github.com/repos/$owner/$repo/releases/latest"
  }

  if ($apiUrl) {
    Assert-SafeHttpsUrl $apiUrl "GitHub API 地址"
    Write-Info "正在解析 GitHub Release 下载地址: $apiUrl"
    $headers = @{
      "Accept"     = "application/vnd.github+json"
      "User-Agent" = "agy-family-updater/1.4.1"
    }
    $rel = Invoke-RestMethod -Uri $apiUrl -Headers $headers -TimeoutSec 20 @ProxyParams
    if ($rel -and $rel.assets) {
      foreach ($asset in $rel.assets) {
        if ($asset.name -like "agy-family-client-*.zip" -and $asset.browser_download_url) {
          Write-Info "已匹配成员成品包: $($asset.name)"
          return [string]$asset.browser_download_url
        }
      }
      foreach ($asset in $rel.assets) {
        if ($asset.name -like "*.zip" -and $asset.browser_download_url) {
          Write-Info "已匹配压缩包附件: $($asset.name)"
          return [string]$asset.browser_download_url
        }
      }
    }
    if ($rel -and $rel.zipball_url) {
      Write-Info "未找到预打包 ZIP 附件，回退使用源码归档包。"
      return [string]$rel.zipball_url
    }
    throw "GitHub Release 中未找到可下载的 ZIP 文件。"
  }

  return $u
}

function Find-PackageRoot([string]$ExtractDir) {
  if (Test-Path (Join-Path $ExtractDir "collector\bin\agy-family-collect.mjs")) {
    return $ExtractDir
  }
  $children = Get-ChildItem -Path $ExtractDir -Directory
  foreach ($d in $children) {
    if (Test-Path (Join-Path $d.FullName "collector\bin\agy-family-collect.mjs")) {
      return $d.FullName
    }
  }
  return $null
}

function Test-FilesIdentical([string]$PathA, [string]$PathB) {
  if (-not (Test-Path $PathA) -or -not (Test-Path $PathB)) { return $false }
  $bytesA = [System.IO.File]::ReadAllBytes($PathA)
  $bytesB = [System.IO.File]::ReadAllBytes($PathB)
  if ($bytesA.Length -ne $bytesB.Length) { return $false }
  for ($i = 0; $i -lt $bytesA.Length; $i++) {
    if ($bytesA[$i] -ne $bytesB[$i]) { return $false }
  }
  return $true
}

function Copy-SafeUpdateFiles([string]$SourceRoot, [string]$DestRoot) {
  $destCollector = Join-Path $DestRoot "collector"
  $destBin       = Join-Path $destCollector "bin"
  $destLib       = Join-Path $destCollector "lib"
  $destSinks     = Join-Path $destLib "sinks"
  $destScripts   = Join-Path $DestRoot "scripts"

  New-Item -ItemType Directory -Force -Path $destBin     | Out-Null
  New-Item -ItemType Directory -Force -Path $destSinks   | Out-Null
  New-Item -ItemType Directory -Force -Path $destScripts | Out-Null

  # Strictly whitelist code files only — NEVER touch collector\config.json or collector\state.json
  # Copy collector\package.json LAST so a mid-copy failure leaves the old version in place for retry.
  foreach ($relFile in @("collector\config.example.json", "README.md")) {
    $src = Join-Path $SourceRoot $relFile
    if (Test-Path $src) {
      Copy-Item -Path $src -Destination (Join-Path $DestRoot $relFile) -Force
    }
  }

  $srcBin = Join-Path $SourceRoot "collector\bin"
  if (Test-Path $srcBin) {
    Get-ChildItem -Path $srcBin -Filter "*.mjs" -File | ForEach-Object {
      Copy-Item -Path $_.FullName -Destination (Join-Path $destBin $_.Name) -Force
    }
  }

  $srcLib = Join-Path $SourceRoot "collector\lib"
  if (Test-Path $srcLib) {
    Get-ChildItem -Path $srcLib -Filter "*.mjs" -File | ForEach-Object {
      Copy-Item -Path $_.FullName -Destination (Join-Path $destLib $_.Name) -Force
    }
  }

  $srcSinks = Join-Path $SourceRoot "collector\lib\sinks"
  if (Test-Path $srcSinks) {
    Get-ChildItem -Path $srcSinks -Filter "*.mjs" -File | ForEach-Object {
      Copy-Item -Path $_.FullName -Destination (Join-Path $destSinks $_.Name) -Force
    }
  }

  $srcScripts = Join-Path $SourceRoot "scripts"
  if (Test-Path $srcScripts) {
    Get-ChildItem -Path $srcScripts -File | Where-Object { $_.Name -ne "pack-client.ps1" } | ForEach-Object {
      Copy-Item -Path $_.FullName -Destination (Join-Path $destScripts $_.Name) -Force
    }
  }

  Get-ChildItem -Path $SourceRoot -Filter "Windows*.bat" -File | ForEach-Object {
    $dstBat = Join-Path $DestRoot $_.Name
    if (-not (Test-FilesIdentical $_.FullName $dstBat)) {
      Copy-Item -Path $_.FullName -Destination $dstBat -Force
    }
  }

  # Commit version marker LAST
  $srcPkgJson = Join-Path $SourceRoot "collector\package.json"
  if (Test-Path $srcPkgJson) {
    Copy-Item -Path $srcPkgJson -Destination (Join-Path $DestRoot "collector\package.json") -Force
  }
}

function Test-InteractiveTerminal {
  try {
    return ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected)
  } catch {
    return $false
  }
}

function Extract-GitHubRepoFromUrl([string]$Url) {
  if ([string]::IsNullOrWhiteSpace($Url)) { return "" }
  $trimmed = $Url.Trim()
  if ($trimmed -match '^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)(?:/|$)') {
    $repo = $Matches[1] -replace '\.git$', ''
    $parts = $repo -split '/'
    if ($parts.Length -eq 2 -and $parts[0] -notin @(".", "..") -and $parts[1] -notin @(".", "..") -and $repo -match '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') {
      return $repo
    }
  }
  return ""
}

function Read-AutoUpdateConfigState([string]$NodeExe, [string]$ConfigFile) {
  $prevPath = $env:AGY_READ_CONFIG_PATH
  $env:AGY_READ_CONFIG_PATH = $ConfigFile
  try {
    $js = 'const fs = require("node:fs"); const raw = fs.readFileSync(process.env.AGY_READ_CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""); const cfg = JSON.parse(raw); if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) process.exit(2); const hasKey = Object.prototype.hasOwnProperty.call(cfg, "autoUpdate"); const enabled = cfg.autoUpdate === true; const repo = typeof cfg.autoUpdateRepo === "string" ? cfg.autoUpdateRepo.trim() : ""; process.stdout.write(JSON.stringify({ hasKey, enabled, repo }));'
    $out = & $NodeExe --no-warnings -e $js
    if ($LASTEXITCODE -ne 0 -or -not $out) { return $null }
    $rawJson = ($out -join "`n").Trim()
    return ($rawJson | ConvertFrom-Json)
  } catch {
    return $null
  } finally {
    $env:AGY_READ_CONFIG_PATH = $prevPath
  }
}

function Write-AutoUpdateConfigState([string]$NodeExe, [string]$ConfigFile, [bool]$Enabled, [string]$RepoToSet) {
  $prevPath = $env:AGY_PATCH_CONFIG_PATH
  $prevEnabled = $env:AGY_PATCH_AUTO_UPDATE
  $prevRepo = $env:AGY_PATCH_AUTO_UPDATE_REPO
  $env:AGY_PATCH_CONFIG_PATH = $ConfigFile
  $env:AGY_PATCH_AUTO_UPDATE = if ($Enabled) { "true" } else { "false" }
  $env:AGY_PATCH_AUTO_UPDATE_REPO = if ($null -eq $RepoToSet) { "" } else { $RepoToSet.Trim() }
  try {
    $js = 'const fs = require("node:fs"); const path = require("node:path"); const cfgPath = process.env.AGY_PATCH_CONFIG_PATH; const enabled = process.env.AGY_PATCH_AUTO_UPDATE === "true"; const repoVal = (process.env.AGY_PATCH_AUTO_UPDATE_REPO || "").trim(); const raw = fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""); const cfg = JSON.parse(raw); if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) { throw new Error("config.json must be a JSON object"); } cfg.autoUpdate = enabled; if (repoVal) { cfg.autoUpdateRepo = repoVal; } const dir = path.dirname(cfgPath); const base = path.basename(cfgPath); const tmpPath = path.join(dir, "." + base + ".tmp." + process.pid + "." + Date.now()); const content = JSON.stringify(cfg, null, 2) + "\n"; try { fs.writeFileSync(tmpPath, content, "utf8"); fs.renameSync(tmpPath, cfgPath); } catch (err) { try { fs.unlinkSync(tmpPath); } catch {} throw err; }'
    & $NodeExe --no-warnings -e $js
    return ($LASTEXITCODE -eq 0)
  } catch {
    return $false
  } finally {
    $env:AGY_PATCH_CONFIG_PATH = $prevPath
    $env:AGY_PATCH_AUTO_UPDATE = $prevEnabled
    $env:AGY_PATCH_AUTO_UPDATE_REPO = $prevRepo
  }
}

$script:autoUpdatePrompted = $false

function Invoke-AutoUpdateTogglePrompt([string]$RepoRoot, [string]$ConfigFile, [string[]]$CandidateUrls) {
  if ($script:autoUpdatePrompted) { return }

  # Strict anti-hang gates: all 5 conditions must hold
  if ($CheckOnly) { return }
  if ($SkipSync -or $NonInteractive) { return }
  if (-not (Test-InteractiveTerminal)) { return }
  if (Test-Path (Join-Path $RepoRoot ".git")) { return }
  if (-not (Test-Path $ConfigFile)) { return }

  $script:autoUpdatePrompted = $true

  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    Write-Warn "未检测到 Node.js，无法自动修改 config.json 的后台静默自动更新设置。"
    return
  }
  $nodeExe = $nodeCmd.Source

  $state = Read-AutoUpdateConfigState -NodeExe $nodeExe -ConfigFile $ConfigFile
  if ($null -eq $state) {
    Write-Warn "无法解析配置文件 $ConfigFile，已跳过后台静默自动更新开关提示。"
    return
  }

  $detectedRepo = ""
  foreach ($u in $CandidateUrls) {
    if (-not [string]::IsNullOrWhiteSpace($u)) {
      $r = Extract-GitHubRepoFromUrl $u
      if (-not [string]::IsNullOrWhiteSpace($r)) {
        $detectedRepo = $r
        break
      }
    }
  }

  $isEnabled = [bool]$state.enabled
  $hasKey = [bool]$state.hasKey
  $existingRepo = if ($state.repo) { ([string]$state.repo).Trim() } else { "" }

  Write-Host ""
  if (-not $isEnabled) {
    $displayRepo = if (-not [string]::IsNullOrWhiteSpace($existingRepo)) { $existingRepo } else { $detectedRepo }
    Write-Host "------------------------------------------------------------" -ForegroundColor DarkCyan
    Write-Host "  后台静默自动更新：当前 [未开启]" -ForegroundColor Yellow
    Write-Host "  开启后，新版本经云端 SHA-256 校验通过将在后台自动静默升级（零弹窗）" -ForegroundColor Gray
    if (-not [string]::IsNullOrWhiteSpace($displayRepo)) {
      Write-Host "  自动绑定官方仓库：$displayRepo" -ForegroundColor Gray
    }
    Write-Host "------------------------------------------------------------" -ForegroundColor DarkCyan
    $rawAns = Read-Host "是否现在一键开启后台静默自动更新？[Y/n]（直接按回车 = 开启）"
    $ans = if ($null -eq $rawAns) { "" } else { ([string]$rawAns).Trim() }

    if ([string]::IsNullOrWhiteSpace($ans) -or $ans -match '^(?i)(y|yes)$') {
      $repoToWrite = if ([string]::IsNullOrWhiteSpace($existingRepo) -and -not [string]::IsNullOrWhiteSpace($detectedRepo)) { $detectedRepo } else { "" }
      $okWrite = Write-AutoUpdateConfigState -NodeExe $nodeExe -ConfigFile $ConfigFile -Enabled $true -RepoToSet $repoToWrite
      if ($okWrite) {
        if (-not [string]::IsNullOrWhiteSpace($repoToWrite)) {
          Write-Ok "已开启后台静默自动更新（已自动写入 config.json，绑定仓库：$repoToWrite）！"
        } elseif (-not [string]::IsNullOrWhiteSpace($existingRepo)) {
          Write-Ok "已开启后台静默自动更新（已自动写入 config.json，绑定仓库：$existingRepo）！"
        } else {
          Write-Ok "已开启后台静默自动更新（已自动写入 config.json）！"
        }
      } else {
        Write-Warn "写入 $ConfigFile 失败，请稍后检查文件权限或手动设置 autoUpdate。"
      }
    } elseif ($ans -match '^(?i)(n|no)$') {
      if (-not $hasKey) {
        [void](Write-AutoUpdateConfigState -NodeExe $nodeExe -ConfigFile $ConfigFile -Enabled $false -RepoToSet "")
      }
      Write-Info "已保持关闭（后续随时可再次双击本脚本开启）。"
    } else {
      Write-Info "已保持关闭（后续随时可再次双击本脚本开启）。"
    }
  } else {
    $bindLabel = if (-not [string]::IsNullOrWhiteSpace($existingRepo)) { $existingRepo } else { "未限制仓库" }
    Write-Host "------------------------------------------------------------" -ForegroundColor DarkCyan
    Write-Host "  后台静默自动更新：当前 [已开启]（绑定：$bindLabel）" -ForegroundColor Green
    Write-Host "------------------------------------------------------------" -ForegroundColor DarkCyan
    $rawAns = Read-Host "直接按回车保持开启，或输入 N 回车关闭自动更新"
    $ans = if ($null -eq $rawAns) { "" } else { ([string]$rawAns).Trim() }

    if ($ans -match '^(?i)(n|no)$') {
      $okWrite = Write-AutoUpdateConfigState -NodeExe $nodeExe -ConfigFile $ConfigFile -Enabled $false -RepoToSet ""
      if ($okWrite) {
        Write-Warn "已关闭后台静默自动更新（已更新 config.json）。"
      } else {
        Write-Warn "写入 $ConfigFile 失败，请稍后检查文件权限或手动修改 autoUpdate。"
      }
    } else {
      if ([string]::IsNullOrWhiteSpace($existingRepo) -and -not [string]::IsNullOrWhiteSpace($detectedRepo)) {
        $okBind = Write-AutoUpdateConfigState -NodeExe $nodeExe -ConfigFile $ConfigFile -Enabled $true -RepoToSet $detectedRepo
        if ($okBind) {
          Write-Ok "保持后台静默自动更新开启状态（已自动补齐官方仓库绑定：$detectedRepo）。"
        } else {
          Write-Ok "保持后台静默自动更新开启状态。"
        }
      } else {
        Write-Ok "保持后台静默自动更新开启状态。"
      }
    }
  }
}

$exitCode = 0
$tempRoot = $null

try {
  Write-Host ""
  Write-Host "============================================================" -ForegroundColor Cyan
  Write-Host "   Antigravity 家庭组额度监控 — Windows 一键更新" -ForegroundColor Cyan
  Write-Host "============================================================" -ForegroundColor Cyan
  Write-Host ""

  $scriptDir    = Split-Path -Parent $MyInvocation.MyCommand.Path
  $repoRoot     = (Resolve-Path (Join-Path $scriptDir "..")).Path
  $collectorDir = Join-Path $repoRoot "collector"

  $normalizedExpectedSha256 = Normalize-Sha256 $ExpectedSha256
  if ($null -eq $normalizedExpectedSha256) {
    throw "参数 -ExpectedSha256 格式无效（必须为 64 位十六进制 SHA-256，可选 sha256: 前缀）: $ExpectedSha256"
  }

  $trimmedAllowedRepo = $AllowedRepo.Trim()
  if (-not [string]::IsNullOrWhiteSpace($trimmedAllowedRepo)) {
    if ($trimmedAllowedRepo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') {
      throw "参数 -AllowedRepo 格式无效（必须为 owner/repo）: $AllowedRepo"
    }
  }

  if (-not (Test-Path (Join-Path $collectorDir "bin\agy-family-collect.mjs"))) {
    throw "未找到采集器目录: $collectorDir"
  }

  $localVer = Read-LocalVersion $collectorDir
  Write-Info "本机当前版本: v$localVer"

  $cfgPath = if (-not [string]::IsNullOrWhiteSpace($ConfigPath)) {
    $ConfigPath
  } else {
    Join-Path $collectorDir "config.json"
  }

  $resolvedEndpoint = $Endpoint.Trim()
  $configuredProxy = ""
  if (Test-Path $cfgPath) {
    try {
      $cfgObj = Get-Content -Path $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if (-not $resolvedEndpoint -and $cfgObj -and ($cfgObj.PSObject.Properties.Name -contains "endpoint") -and $cfgObj.endpoint) {
        $resolvedEndpoint = ([string]$cfgObj.endpoint).Trim()
      }
      if ($cfgObj -and ($cfgObj.PSObject.Properties.Name -contains "proxy") -and $cfgObj.proxy) {
        $configuredProxy = ([string]$cfgObj.proxy).Trim()
      }
    } catch {
      Write-Warn "读取配置文件 $cfgPath 失败，将跳过自动读取云端地址与代理设置。"
    }
  }

  $proxyParams = @{}
  if (-not [string]::IsNullOrWhiteSpace($configuredProxy)) {
    $proxyParams["Proxy"] = $configuredProxy
    Write-Info "已从 config.json 加载代理配置。"
  }

  $remoteVer = $null
  $serverReleaseUrl = ""
  $serverReleaseSha256 = ""

  if ($resolvedEndpoint) {
    if (-not (Test-SafeEndpointUrl $resolvedEndpoint)) {
      Write-Warn "检测到非 HTTPS 服务端地址（$resolvedEndpoint），出于安全考虑跳过自动信任云端下发的更新链接。"
    } else {
      $healthUrl = $resolvedEndpoint.TrimEnd('/') + "/api/v1/health"
      Write-Info "正在查询云端最新版本: $healthUrl"
      try {
        $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 15 -Headers @{ "User-Agent" = "agy-family-updater/$localVer" } @proxyParams
        if ($health) {
          if ($health.PSObject.Properties.Name -contains "latest_collector_version" -and $health.latest_collector_version) {
            $remoteVer = ([string]$health.latest_collector_version).Trim() -replace '^[vV]', ''
          } elseif ($health.PSObject.Properties.Name -contains "version" -and $health.version) {
            $remoteVer = ([string]$health.version).Trim() -replace '^[vV]', ''
          }
          if ($health.PSObject.Properties.Name -contains "release_download_url" -and $health.release_download_url) {
            $serverReleaseUrl = ([string]$health.release_download_url).Trim()
          }
          if ($health.PSObject.Properties.Name -contains "release_sha256" -and $null -ne $health.release_sha256) {
            $rawHealthSha = [string]$health.release_sha256
            if (-not [string]::IsNullOrWhiteSpace($rawHealthSha)) {
              $normHealthSha = Normalize-Sha256 $rawHealthSha
              if ($null -ne $normHealthSha) {
                $serverReleaseSha256 = $normHealthSha
              } else {
                Write-Warn "云端返回的 release_sha256 格式无效，已忽略。"
              }
            }
          }
        }
        if ($remoteVer) {
          Write-Info "云端最新版本: v$remoteVer"
        }
      } catch {
        Write-Warn "查询云端版本失败（$($_.Exception.Message)），将继续尝试本地更新逻辑。"
      }
    }
  } else {
    Write-Warn "未检测到已配置的云端地址（collector\config.json），跳过云端版本比对。"
  }

  if ($remoteVer) {
    $cmp = Compare-SemVer $localVer $remoteVer
    if ($null -ne $cmp -and $cmp -ge 0 -and -not $Force) {
      Write-Ok "当前已是最新版本（v$localVer >= v$remoteVer），无需更新！"
      Invoke-AutoUpdateTogglePrompt -RepoRoot $repoRoot -ConfigFile $cfgPath -CandidateUrls @($serverReleaseUrl, $ZipUrl)
      if (-not $CheckOnly -and -not $SkipSync -and (Test-Path $cfgPath)) {
        $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
        if ($nodeCmd) {
          Write-Info "正在执行一次快速同步，确保看板状态最新..."
          & $nodeCmd.Source --no-warnings (Join-Path $collectorDir "bin\agy-family-collect.mjs") --config $cfgPath --once --jitter 0
        }
      }
      return
    }
    if ($null -ne $cmp -and $cmp -lt 0) {
      Write-Warn "发现新版本: v$localVer -> v$remoteVer"
    }
  }

  if ($CheckOnly) {
    Write-Info "当前为仅检查模式（-CheckOnly），未执行文件覆盖。"
    return
  }

  $isGitRepo = (Test-Path (Join-Path $repoRoot ".git")) -and ($null -ne (Get-Command git -ErrorAction SilentlyContinue))
  $didUpdate = $false
  $usedCandidateUrl = ""
  $usedDownloadUrl = ""

  if ($isGitRepo -and [string]::IsNullOrWhiteSpace($ZipUrl)) {
    Write-Info "检测到 Git 仓库，正在使用 git pull --ff-only 拉取最新代码..."
    Push-Location $repoRoot
    try {
      $dirty = & git status --porcelain --untracked-files=no
      if ($dirty) {
        Write-Warn "检测到已跟踪文件存在本地改动，已取消 git pull 以免覆盖你的修改："
        Write-Host ($dirty -join [Environment]::NewLine) -ForegroundColor Yellow
        throw "请先提交或暂存本地改动后再更新，或传入 -ZipUrl 使用发布包更新。"
      }
      & git fetch --tags
      if ($LASTEXITCODE -ne 0) { throw "git fetch 失败（退出码 $LASTEXITCODE）。" }
      & git pull --ff-only
      if ($LASTEXITCODE -ne 0) { throw "git pull --ff-only 失败（退出码 $LASTEXITCODE）。" }
      $didUpdate = $true
      Write-Ok "Git 代码更新完成！"
    } finally {
      Pop-Location
    }
  } else {
    $usedServerReleaseUrl = $false
    $candidateUrl = if (-not [string]::IsNullOrWhiteSpace($ZipUrl)) {
      $ZipUrl.Trim()
    } elseif (-not [string]::IsNullOrWhiteSpace($serverReleaseUrl)) {
      $usedServerReleaseUrl = $true
      $serverReleaseUrl
    } else {
      ""
    }

    if (-not $candidateUrl) {
      Write-Warn "管理员尚未在看板「家庭管理 -> 系统设置」中填写更新包 / Release 链接。"
      if (-not $NonInteractive -and -not $SkipSync -and (Test-InteractiveTerminal)) {
        Write-Host "你可以直接粘贴 GitHub Releases 页面链接或 .zip 下载地址（直接回车取消）：" -ForegroundColor Gray
        $pasted = Read-Host "更新链接"
        if (-not [string]::IsNullOrWhiteSpace($pasted)) {
          $candidateUrl = $pasted.Trim()
        }
      }
    }

    if (-not $candidateUrl) {
      throw "未获取到更新包下载链接。请联系管理员在网页看板「家庭管理 -> 系统设置」填写更新链接，或手动下载新版 ZIP 解压覆盖（注意保留 collector\config.json）。"
    }

    Assert-SafeHttpsUrl $candidateUrl "更新链接"

    if (-not [string]::IsNullOrWhiteSpace($trimmedAllowedRepo)) {
      $repoPattern = '^https://github\.com/' + [regex]::Escape($trimmedAllowedRepo) + '(?:/|$)'
      if ($candidateUrl -inotmatch $repoPattern) {
        throw "更新链接域名或仓库不在允许列表内（仅允许 https://github.com/$trimmedAllowedRepo/...）: $candidateUrl"
      }
    }

    $effectiveSha256 = ""
    if (-not [string]::IsNullOrWhiteSpace($normalizedExpectedSha256)) {
      $effectiveSha256 = $normalizedExpectedSha256
    } elseif ($usedServerReleaseUrl -and -not [string]::IsNullOrWhiteSpace($serverReleaseSha256)) {
      $effectiveSha256 = $serverReleaseSha256
    }

    $downloadUrl = Resolve-ReleaseZipUrl $candidateUrl $proxyParams
    if (-not $downloadUrl) {
      throw "无法解析有效的下载链接: $candidateUrl"
    }
    Assert-SafeHttpsUrl $downloadUrl "最终下载地址"
    $usedCandidateUrl = $candidateUrl
    $usedDownloadUrl = $downloadUrl

    $tempRoot   = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-update-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
    $zipFile    = Join-Path $tempRoot "release.zip"
    $extractDir = Join-Path $tempRoot "extracted"
    New-Item -ItemType Directory -Force -Path $extractDir | Out-Null

    Write-Info "正在下载更新包: $downloadUrl"
    Invoke-WebRequest -Uri $downloadUrl -OutFile $zipFile -UseBasicParsing -TimeoutSec 60 -Headers @{ "User-Agent" = "agy-family-updater/$localVer" } @proxyParams

    $zipInfo = Get-Item $zipFile
    if ($zipInfo.Length -lt 4) {
      throw "下载的更新包文件过小或为空，不是有效的 ZIP 文件。"
    }
    $magic = New-Object byte[] 2
    $mfs = [System.IO.File]::OpenRead($zipFile)
    try {
      [void]$mfs.Read($magic, 0, 2)
    } finally {
      $mfs.Dispose()
    }
    if ($magic[0] -ne 0x50 -or $magic[1] -ne 0x4B) {
      throw "下载的文件不是有效的 ZIP 压缩包（缺少 PK 文件头，可能被网络代理或登录页拦截）。"
    }

    $actualSha256 = Get-FileSha256Hex $zipFile
    Write-Info "更新包 SHA-256: $actualSha256"
    if (-not [string]::IsNullOrWhiteSpace($effectiveSha256)) {
      if ($actualSha256 -ne $effectiveSha256) {
        throw "更新包 SHA-256 校验失败！期望: $effectiveSha256，实际: $actualSha256（已拒绝解压覆盖）"
      }
      Write-Ok "SHA-256 完整性校验通过！"
    }

    Write-Info "正在解压并校验更新包完整性..."
    Expand-Archive -Path $zipFile -DestinationPath $extractDir -Force

    $pkgRoot = Find-PackageRoot $extractDir
    if (-not $pkgRoot) {
      throw "压缩包结构无效：未在包内找到 collector\bin\agy-family-collect.mjs。"
    }

    $newPkgVer = Read-LocalVersion (Join-Path $pkgRoot "collector")
    if (-not $Force) {
      if ($newPkgVer -eq "0.0.0") {
        throw "更新包版本无效（v0.0.0），已中止更新。如确认需要强制覆盖请添加 -Force。"
      }
      $pkgCmp = Compare-SemVer $newPkgVer $localVer
      if ($null -eq $pkgCmp) {
        throw "无法比对更新包版本（v$newPkgVer vs v$localVer），已中止更新。如确认需要强制覆盖请添加 -Force。"
      }
      if ($pkgCmp -lt 0) {
        throw "检测到降级（本机 v$localVer -> 更新包 v$newPkgVer），已拒绝覆盖。如确实需要降级请添加 -Force。"
      }
    }

    Write-Info "已校验更新包版本: v$newPkgVer（将严格保留本机 config.json 与 state.json）"

    try {
      Copy-SafeUpdateFiles -SourceRoot $pkgRoot -DestRoot $repoRoot
    } catch {
      throw "更新未完成，请重新运行（原因: $($_.Exception.Message)）"
    }
    $didUpdate = $true
    Write-Ok "文件覆盖完成！你的 config.json 和 state.json 已完整保留。"
  }

  $afterVer = Read-LocalVersion $collectorDir
  if ($didUpdate) {
    Write-Ok "升级完成：v$localVer -> v$afterVer"
  }

  Invoke-AutoUpdateTogglePrompt -RepoRoot $repoRoot -ConfigFile $cfgPath -CandidateUrls @($serverReleaseUrl, $usedCandidateUrl, $usedDownloadUrl)

  if (-not $SkipSync) {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd) {
      if (Test-Path $cfgPath) {
        Write-Host ""
        Write-Info "正在运行更新后自检..."
        & $nodeCmd.Source --no-warnings (Join-Path $collectorDir "bin\agy-family-doctor.mjs") --config $cfgPath
        if ($LASTEXITCODE -ne 0) {
          Write-Warn "自检返回非零状态（$LASTEXITCODE），请检查上方提示。"
        }

        Write-Host ""
        Write-Info "正在执行一次快速同步以向看板上报新版本号 (v$afterVer)..."
        & $nodeCmd.Source --no-warnings (Join-Path $collectorDir "bin\agy-family-collect.mjs") --config $cfgPath --once --jitter 0
        if ($LASTEXITCODE -eq 0) {
          Write-Ok "同步完成！刷新网页看板后即可看到设备版本已更新为 v$afterVer。"
        } else {
          Write-Warn "快速同步失败（退出码 $LASTEXITCODE），后台计划任务仍会在下次触发时自动重试。"
        }
      } else {
        Write-Warn "尚未配置 collector\config.json，跳过自动同步。如需启用监控请运行 Windows一键安装.bat。"
      }
    } else {
      Write-Warn "未检测到 Node.js，跳过更新后自检与同步。"
    }
  }
} catch {
  $exitCode = 1
  Write-Host ""
  Write-Err $_.Exception.Message
} finally {
  if ($tempRoot -and (Test-Path $tempRoot)) {
    try { [System.IO.Directory]::Delete($tempRoot, $true) } catch {}
  }
  if ($PauseOnExit -and -not $NonInteractive -and (Test-InteractiveTerminal)) {
    Write-Host ""
    Read-Host "按回车键关闭窗口" | Out-Null
  }
}

exit $exitCode
