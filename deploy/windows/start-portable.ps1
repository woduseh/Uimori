param(
  [string]$Root = '',
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
try { & "$env:SystemRoot\System32\chcp.com" 65001 > $null } catch {}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

if (-not $Root) {
  $Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
}
$Root = [System.IO.Path]::GetFullPath($Root)
$AppDir = Join-Path $Root 'app'
$DataDir = Join-Path $Root 'data'
$AcpHomeDir = Join-Path $DataDir 'acp-home'
$AcpWorkDir = Join-Path $DataDir 'acp-work'
$BackupDir = Join-Path $Root 'backups'

foreach ($dir in @($DataDir, $AcpHomeDir, $AcpWorkDir, $BackupDir)) {
  if (-not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }
}

$Port = if ($env:UIMORI_PORT) { $env:UIMORI_PORT } else { '4310' }
$AppUrl = "http://127.0.0.1:$Port"
$HealthUrl = "$AppUrl/api/health"
$SuppressBrowser = $NoBrowser.IsPresent -or ($env:UIMORI_NO_BROWSER -eq '1')

function Test-UimoriReady([string]$Url) {
  try {
    $res = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
    return ($res.StatusCode -eq 200)
  } catch {
    return $false
  }
}

if (Test-UimoriReady -Url $HealthUrl) {
  Write-Host ''
  Write-Host "우이모리가 이미 실행 중이에요 ($AppUrl)." -ForegroundColor Cyan
  if (-not $SuppressBrowser) {
    Write-Host '브라우저에서 우이모리 화면을 열게요.'
    Start-Process $AppUrl | Out-Null
  }
  exit 0
}

$BundledNode = Join-Path $AppDir 'runtime\node.exe'
$NodeExe = if (Test-Path -LiteralPath $BundledNode) {
  $BundledNode
} elseif ($env:UIMORI_PORTABLE_SYSTEM_NODE -eq '1') {
  (Get-Command node -ErrorAction Stop).Source
} else {
  Write-Error "내장 Node 실행 파일($BundledNode)을 찾지 못했어요. 압축이 온전히 풀렸는지 확인해 주세요."
  exit 1
}

$EntryScript = Join-Path $AppDir 'dist\server\index.js'
if (-not (Test-Path -LiteralPath $EntryScript)) {
  Write-Error "우이모리 서버 파일($EntryScript)을 찾지 못했어요. 압축을 모두 푼 뒤 실행해 주세요."
  exit 1
}

if (-not $env:NODE_ENV) { $env:NODE_ENV = 'production' }
if (-not $env:UIMORI_DB) { $env:UIMORI_DB = Join-Path $DataDir 'uimori.sqlite' }
if (-not $env:UIMORI_BACKUP_DIR) { $env:UIMORI_BACKUP_DIR = $BackupDir }
if (-not $env:UIMORI_ACP_HOME) { $env:UIMORI_ACP_HOME = $AcpHomeDir }
if (-not $env:UIMORI_ACP_WORK) { $env:UIMORI_ACP_WORK = $AcpWorkDir }

Write-Host ''
Write-Host '========================================================' -ForegroundColor Cyan
Write-Host '  Uimori (우이모리) 로컬 작업실을 시작해요' -ForegroundColor Cyan
Write-Host "  주소:   $AppUrl"
Write-Host "  데이터: $($env:UIMORI_DB)"
Write-Host "  백업:   $($env:UIMORI_BACKUP_DIR)"
Write-Host '  종료하려면 이 창에서 Ctrl+C를 누르세요.'
Write-Host '========================================================' -ForegroundColor Cyan
Write-Host ''

$OpenerPowerShell = $null
$OpenerAsync = $null
if (-not $SuppressBrowser) {
  $OpenerPowerShell = [powershell]::Create()
  [void]$OpenerPowerShell.AddScript({
    param([string]$CheckUrl, [string]$OpenUrl)
    for ($i = 0; $i -lt 80; $i++) {
      Start-Sleep -Milliseconds 250
      try {
        $resp = Invoke-WebRequest -Uri $CheckUrl -UseBasicParsing -TimeoutSec 2
        if ($resp.StatusCode -eq 200) {
          Start-Process $OpenUrl | Out-Null
          return
        }
      } catch {}
    }
  }).AddArgument($HealthUrl).AddArgument($AppUrl)
  $OpenerAsync = $OpenerPowerShell.BeginInvoke()
}

Push-Location -LiteralPath $AppDir
try {
  & $NodeExe 'dist\server\index.js'
  $ExitCode = $LASTEXITCODE
} finally {
  Pop-Location
  if ($OpenerPowerShell) {
    try { $OpenerPowerShell.Stop() } catch {}
    $OpenerPowerShell.Dispose()
  }
}

exit $ExitCode
