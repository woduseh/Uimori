param(
  [string]$Root = '',
  [string]$Tag = '',
  [string]$ZipPath = '',
  [string]$Repo = 'woduseh/Uimori',
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
try { & "$env:SystemRoot\System32\chcp.com" 65001 > $null } catch {}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

if (-not $Root) {
  $Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
}
$Root = [System.IO.Path]::GetFullPath($Root)
$AppDir = Join-Path $Root 'app'
# A failed previous swap may still be the only copy of the old runtime.
$RunId = [Guid]::NewGuid().ToString('N')
$StagingDir = Join-Path $Root ".update-staging-$RunId"
$PrevDir = Join-Path $Root "app.prev-$RunId"

if (-not (Test-Path -LiteralPath (Join-Path $AppDir 'package.json'))) {
  throw "우이모리 포터블 폴더($AppDir)를 찾지 못했어요. 압축을 푼 우이모리 폴더에서 실행해 주세요."
}

$CurrentPkg = Get-Content -LiteralPath (Join-Path $AppDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$CurrentVersion = [string]$CurrentPkg.version
$Port = if ($env:UIMORI_PORT) { $env:UIMORI_PORT } else { '4310' }
$HealthUrl = "http://127.0.0.1:$Port/api/health"

# 1. Refuse update while server is active so WAL/writes are never interrupted
$RunningBundled = @(
  Get-Process -Name 'node' -ErrorAction SilentlyContinue | Where-Object {
    try {
      $_.Path -and $_.Path.StartsWith("$AppDir\", [System.StringComparison]::OrdinalIgnoreCase)
    } catch {
      $false
    }
  }
)
$HealthResponding = $false
if (-not $ZipPath -or $env:UIMORI_SKIP_PORT_CHECK -ne '1') {
  try {
    $res = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 2
    if ($res.StatusCode -eq 200) { $HealthResponding = $true }
  } catch {}
}

if ($RunningBundled.Count -gt 0 -or $HealthResponding) {
  throw "우이모리가 현재 실행 중이에요. 원고와 데이터베이스 보호를 위해 먼저 실행 중인 우이모리 창에서 Ctrl+C로 서버를 종료한 뒤 업데이트를 다시 실행해 주세요."
}

function Get-Sha256Hex([string]$FilePath) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $stream = [System.IO.File]::OpenRead($FilePath)
  try {
    $hashBytes = $sha.ComputeHash($stream)
    return ([System.BitConverter]::ToString($hashBytes) -replace '-', '').ToLowerInvariant()
  } finally {
    $stream.Dispose()
    $sha.Dispose()
  }
}

function Read-ArchiveChecksum([string]$Path, [string]$ArchiveName) {
  $raw = [System.IO.File]::ReadAllText($Path).Trim()
  if ($raw -notmatch '^([a-fA-F0-9]{64})(?:[ \t]+\*?([^\r\n]+))?$' -or
      ($Matches[2] -and $Matches[2] -ne $ArchiveName)) {
    throw "업데이트 파일($ArchiveName)의 SHA-256 검증 파일 형식이나 파일명이 올바르지 않아요."
  }
  return $Matches[1].ToLowerInvariant()
}

New-Item -ItemType Directory -Path $StagingDir | Out-Null

try {
  $ArchiveFile = ''
  $ExpectedSha256 = ''

  if ($ZipPath) {
    $ResolvedZip = [System.IO.Path]::GetFullPath($ZipPath)
    if (-not (Test-Path -LiteralPath $ResolvedZip)) {
      throw "지정한 업데이트 압축 파일($ResolvedZip)을 찾지 못했어요."
    }
    $ArchiveFile = $ResolvedZip
    $SidecarSha = "$ResolvedZip.sha256"
    if (Test-Path -LiteralPath $SidecarSha) {
      $ExpectedSha256 = Read-ArchiveChecksum $SidecarSha ([System.IO.Path]::GetFileName($ResolvedZip))
    } else {
      Write-Warning '직접 지정한 로컬 ZIP 옆에 .sha256 파일이 없어 SHA-256 검증 없이 진행해요.'
    }
  } else {
    $ApiUrl = if ($Tag) {
      "https://api.github.com/repos/$Repo/releases/tags/$Tag"
    } else {
      "https://api.github.com/repos/$Repo/releases/latest"
    }
    Write-Host "GitHub Releases에서 최신 버전을 확인하고 있어요 ($Repo)..."
    $Headers = @{ 'User-Agent' = "Uimori-Portable-Updater/$CurrentVersion"; 'Accept' = 'application/vnd.github+json' }
    $Release = Invoke-RestMethod -Uri $ApiUrl -Headers $Headers -TimeoutSec 30
    $ReleaseTag = [string]$Release.tag_name
    $CleanTagVersion = $ReleaseTag -replace '^v', ''

    if ((-not $Force.IsPresent) -and ($CleanTagVersion -eq $CurrentVersion)) {
      Write-Host "이미 최신 버전(v$CurrentVersion)을 사용 중이에요." -ForegroundColor Green
      return
    }

    $ZipAsset = @($Release.assets | Where-Object { $_.name -eq "uimori-$ReleaseTag-win-x64.zip" }) | Select-Object -First 1
    if (-not $ZipAsset) {
      throw "릴리스($ReleaseTag)에 Windows 포터블 에셋(win-x64.zip)이 아직 등록되지 않았어요. 잠시 뒤 다시 시도하거나 GitHub Releases 페이지를 확인해 주세요."
    }
    $ShaAsset = @($Release.assets | Where-Object { $_.name -eq "$($ZipAsset.name).sha256" }) | Select-Object -First 1
    if (-not $ShaAsset) {
      throw "릴리스($ReleaseTag)에 SHA-256 검증 파일이 아직 없어요. 잠시 뒤 다시 시도해 주세요."
    }

    $ShaFile = Join-Path $StagingDir 'update.zip.sha256'
    Invoke-WebRequest -Uri $ShaAsset.browser_download_url -Headers $Headers -OutFile $ShaFile -UseBasicParsing
    $ExpectedSha256 = Read-ArchiveChecksum $ShaFile $ZipAsset.name
    $ArchiveFile = Join-Path $StagingDir 'update.zip'
    Write-Host "새 버전($ReleaseTag) 다운로드 중: $($ZipAsset.name)..."
    Invoke-WebRequest -Uri $ZipAsset.browser_download_url -Headers $Headers -OutFile $ArchiveFile -UseBasicParsing
  }

  if ($ExpectedSha256) {
    $ActualSha256 = Get-Sha256Hex -FilePath $ArchiveFile
    if ($ActualSha256 -ne $ExpectedSha256) {
      throw "다운로드한 파일의 SHA-256 해시가 일치하지 않아요 (예상: $ExpectedSha256, 실제: $ActualSha256)."
    }
  }

  $ExtractDir = Join-Path $StagingDir 'extracted'
  Write-Host '압축 해제 및 새 런타임 검증 중...'
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($ArchiveFile, $ExtractDir)

  $CandidateRoot = $ExtractDir
  if (-not (Test-Path -LiteralPath (Join-Path $CandidateRoot 'app\package.json'))) {
    $SubDirs = @(Get-ChildItem -LiteralPath $ExtractDir -Directory)
    if ($SubDirs.Count -eq 1 -and (Test-Path -LiteralPath (Join-Path $SubDirs[0].FullName 'app\package.json'))) {
      $CandidateRoot = $SubDirs[0].FullName
    } else {
      throw '압축 파일 안에서 올바른 우이모리 포터블 구조(app\package.json)를 찾지 못했어요.'
    }
  }

  $CandidateApp = Join-Path $CandidateRoot 'app'
  $CandidateEntry = Join-Path $CandidateApp 'dist\server\index.js'
  if (-not (Test-Path -LiteralPath $CandidateEntry)) {
    throw '새 패키지에 빌드된 서버 파일(app\dist\server\index.js)이 없어요.'
  }
  $CandidatePkg = Get-Content -LiteralPath (Join-Path $CandidateApp 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $NextVersion = [string]$CandidatePkg.version
  if ((-not $ZipPath) -and $NextVersion -ne $CleanTagVersion) {
    throw "릴리스($ReleaseTag)와 내려받은 앱의 버전(v$NextVersion)이 달라요."
  }

  # 2. Use the installed version's own DB and external asset readers before swapping app/.
  $SnapshotNode = Join-Path $AppDir 'runtime\node.exe'
  if ((-not (Test-Path -LiteralPath $SnapshotNode)) -and $env:UIMORI_PORTABLE_SYSTEM_NODE -eq '1') {
    $SnapshotNode = (Get-Command node -ErrorAction Stop).Source
  }
  & $SnapshotNode (Join-Path $AppDir 'launcher\snapshot-portable.mjs') $CurrentVersion $NextVersion
  if ($LASTEXITCODE -ne 0) {
    throw '업데이트 전 작업실 백업을 만들지 못해 업데이트를 중단했어요.'
  }

  # 3. Swap the runtime and refresh the launchers, leaving user directories alone.
  Move-Item -LiteralPath $AppDir -Destination $PrevDir
  try {
    Move-Item -LiteralPath $CandidateApp -Destination $AppDir
    foreach ($topFile in @('Uimori 실행.cmd', 'Uimori 업데이트.cmd', 'README-WINDOWS.txt', 'LICENSE', 'THIRD_PARTY_NOTICES.md')) {
      $srcTop = Join-Path $CandidateRoot $topFile
      if (Test-Path -LiteralPath $srcTop) {
        Copy-Item -LiteralPath $srcTop -Destination (Join-Path $Root $topFile) -Force
      }
    }
  } catch {
    Write-Warning '파일 교체 중 오류가 발생해 이전 버전으로 자동 복구하고 있어요...'
    if (Test-Path -LiteralPath $AppDir) {
      Remove-Item -LiteralPath $AppDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $PrevDir) {
      Move-Item -LiteralPath $PrevDir -Destination $AppDir -Force
    }
    throw
  }

  if (Test-Path -LiteralPath $PrevDir) {
    Remove-Item -LiteralPath $PrevDir -Recurse -Force
  }
  Write-Host ''
  Write-Host "우이모리가 v$CurrentVersion 에서 v$NextVersion 버전으로 업데이트됐어요!" -ForegroundColor Green
  Write-Host '기존 원고, 서재, 설정(data/)과 백업(backups/)은 그대로 보존됐어요.'
} finally {
  if (Test-Path -LiteralPath $StagingDir) {
    Remove-Item -LiteralPath $StagingDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
