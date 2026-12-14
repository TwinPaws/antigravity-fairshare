#Requires -Version 5.1
<#
.SYNOPSIS
  打包纯成员端成品压缩包（供 GitHub Release 附件下载，不含后端代码、测试与个人配置）。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\pack-client.ps1 -Version v1.4.0
#>
[CmdletBinding()]
param(
  [string]$Version = "v1.4.0",
  [string]$OutDir = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ($Version -cnotmatch '^v\d+\.\d+\.\d+$') {
  throw "版本号格式无效: '$Version'（必须匹配 ^v\d+\.\d+\.\d+$，例如 v1.3.0）。"
}

$expectedSemver = $Version.Substring(1)
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

$pkgJsonPath = Join-Path $repoRoot "collector\package.json"
if (-not (Test-Path $pkgJsonPath)) {
  throw "未找到 $pkgJsonPath"
}
$pkgObj = Get-Content -Path $pkgJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
$pkgVer = ([string]$pkgObj.version).Trim()
if ($pkgVer -cne $expectedSemver) {
  throw "版本不一致：-Version 为 $Version ($expectedSemver)，但 collector\package.json 为 $pkgVer。"
}

$configMjsPath = Join-Path $repoRoot "collector\lib\config.mjs"
if (-not (Test-Path $configMjsPath)) {
  throw "未找到 $configMjsPath"
}
$configMjsRaw = Get-Content -Path $configMjsPath -Raw -Encoding UTF8
if ($configMjsRaw -notmatch "COLLECTOR_VERSION\s*=\s*['""]([^'""]+)['""]") {
  throw "无法从 collector\lib\config.mjs 解析 COLLECTOR_VERSION。"
}
$collectorVer = $Matches[1].Trim()
if ($collectorVer -cne $expectedSemver) {
  throw "版本不一致：-Version 为 $Version ($expectedSemver)，但 collector\lib\config.mjs COLLECTOR_VERSION 为 $collectorVer。"
}

if (-not $OutDir) {
  $OutDir = Join-Path $repoRoot "tmp\dist"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$pkgName = "agy-family-client-$Version"
$stageRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-pack-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
$stageDir = Join-Path $stageRoot $pkgName
$zipPath = Join-Path $OutDir "$pkgName.zip"

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

try {
  New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $stageDir "collector\bin") | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $stageDir "collector\lib\sinks") | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $stageDir "scripts") | Out-Null

  # Root files (Windows double-click launchers + README)
  foreach ($f in @("README.md", "Windows一键安装.bat", "Windows一键更新.bat", "Windows一键自检.bat", "Windows一键卸载.bat")) {
    $src = Join-Path $repoRoot $f
    if (Test-Path $src) { Copy-Item -Path $src -Destination (Join-Path $stageDir $f) }
  }

  # Clean collector runtime (no config.json, no state.json, no test/)
  Copy-Item -Path (Join-Path $repoRoot "collector\package.json") -Destination (Join-Path $stageDir "collector\package.json")
  Copy-Item -Path (Join-Path $repoRoot "collector\config.example.json") -Destination (Join-Path $stageDir "collector\config.example.json")
  Copy-Item -Path (Join-Path $repoRoot "collector\bin\*.mjs") -Destination (Join-Path $stageDir "collector\bin\")
  Copy-Item -Path (Join-Path $repoRoot "collector\lib\*.mjs") -Destination (Join-Path $stageDir "collector\lib\")
  Copy-Item -Path (Join-Path $repoRoot "collector\lib\sinks\*.mjs") -Destination (Join-Path $stageDir "collector\lib\sinks\")

  # Installers (exclude pack-client.ps1 itself)
  Get-ChildItem -Path (Join-Path $repoRoot "scripts") -File | Where-Object { $_.Name -ne "pack-client.ps1" } | ForEach-Object {
    Copy-Item -Path $_.FullName -Destination (Join-Path $stageDir "scripts\$($_.Name)")
  }

  if (Test-Path $zipPath) { Remove-Item -Path $zipPath }

  # Unix permissions (regular file + 0755 for *.sh, 0644 otherwise) as signed Int32
  $attrExec = [System.Convert]::ToInt32('81ED0000', 16)
  $attrFile = [System.Convert]::ToInt32('81A40000', 16)

  $fs = [System.IO.File]::Open($zipPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  try {
    # Pass $null encoding so .NET sets the UTF-8 flag bit on non-ASCII entry names
    $archive = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create, $false, $null)
    try {
      $stageRootPrefix = $stageRoot.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
      $files = Get-ChildItem -Path $stageDir -Recurse -File | Sort-Object FullName
      foreach ($file in $files) {
        $rel = $file.FullName.Substring($stageRootPrefix.Length).Replace('\', '/')
        $entry = $archive.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime = [DateTimeOffset]$file.LastWriteTimeUtc
        if ($entry.PSObject.Properties.Match('ExternalAttributes').Count -gt 0) {
          if ($file.Extension -ieq '.sh') {
            $entry.ExternalAttributes = $attrExec
          } else {
            $entry.ExternalAttributes = $attrFile
          }
        }
        $inStream = [System.IO.File]::OpenRead($file.FullName)
        try {
          $outStream = $entry.Open()
          try {
            $inStream.CopyTo($outStream)
          } finally {
            $outStream.Dispose()
          }
        } finally {
          $inStream.Dispose()
        }
      }
    } finally {
      $archive.Dispose()
    }
  } finally {
    $fs.Dispose()
  }

  # Set Central Directory VersionMadeBy host OS byte to Unix (0x03) so Info-ZIP unzip
  # honors POSIX ExternalAttributes (0755 on *.sh) and preserves UTF-8 entry names cleanly.
  $zipBytes = [System.IO.File]::ReadAllBytes($zipPath)
  $eocdPos = -1
  $minSearch = [Math]::Max(0, $zipBytes.Length - 65557)
  for ($i = $zipBytes.Length - 22; $i -ge $minSearch; $i--) {
    if ($zipBytes[$i] -eq 0x50 -and $zipBytes[$i + 1] -eq 0x4B -and $zipBytes[$i + 2] -eq 0x05 -and $zipBytes[$i + 3] -eq 0x06) {
      $eocdPos = $i
      break
    }
  }
  if ($eocdPos -ge 0) {
    $entryCount = [System.BitConverter]::ToUInt16($zipBytes, $eocdPos + 10)
    $cdPos = [int][System.BitConverter]::ToUInt32($zipBytes, $eocdPos + 16)
    for ($e = 0; $e -lt $entryCount; $e++) {
      if ($cdPos + 46 -gt $zipBytes.Length) { break }
      if ($zipBytes[$cdPos] -ne 0x50 -or $zipBytes[$cdPos + 1] -ne 0x4B -or $zipBytes[$cdPos + 2] -ne 0x01 -or $zipBytes[$cdPos + 3] -ne 0x02) { break }
      $zipBytes[$cdPos + 5] = 0x03
      $nameLen = [System.BitConverter]::ToUInt16($zipBytes, $cdPos + 28)
      $extraLen = [System.BitConverter]::ToUInt16($zipBytes, $cdPos + 30)
      $commentLen = [System.BitConverter]::ToUInt16($zipBytes, $cdPos + 32)
      $cdPos += 46 + $nameLen + $extraLen + $commentLen
    }
    [System.IO.File]::WriteAllBytes($zipPath, $zipBytes)
  }

  $sha256 = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hashStream = [System.IO.File]::OpenRead($zipPath)
    try {
      $hashBytes = $sha256.ComputeHash($hashStream)
      $zipSha256 = ([System.BitConverter]::ToString($hashBytes) -replace '-', '').ToLowerInvariant()
    } finally {
      $hashStream.Dispose()
    }
  } finally {
    $sha256.Dispose()
  }

  $shaFilePath = "$zipPath.sha256"
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($shaFilePath, "$zipSha256  $pkgName.zip`n", $utf8NoBom)

  $sizeKb = [Math]::Round((Get-Item $zipPath).Length / 1KB, 1)
  Write-Host "[ OK ] 已生成纯净成员成品包: $zipPath ($sizeKb KB)" -ForegroundColor Green
  Write-Host "[ OK ] SHA-256: $zipSha256" -ForegroundColor Green
  Write-Host "[ OK ] 已写入校验文件: $shaFilePath" -ForegroundColor Green
} finally {
  if (Test-Path $stageRoot) {
    [System.IO.Directory]::Delete($stageRoot, $true)
  }
}
