# ModelHub 一键启动脚本（防重复启动，已运行则直接打开本地管理界面）
param(
  [int]$Port = 3738,
  [string]$BindHost = "127.0.0.1",
  [switch]$NoBrowser
)

$ErrorActionPreference = "SilentlyContinue"
$Url = "http://${BindHost}:${Port}"
$HealthUrl = "${Url}/api/health"
$RepoRoot = Split-Path -Parent $PSScriptRoot

function Test-ModelHubReady {
  try {
    $r = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 2
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

if (Test-ModelHubReady) {
  if (-not $NoBrowser) { Start-Process $Url }
  exit 0
}

Set-Location $RepoRoot

$nodeCmd = $null
if ($env:MODELHUB_NODE_PATH -and (Test-Path $env:MODELHUB_NODE_PATH)) {
  $nodeCmd = $env:MODELHUB_NODE_PATH
}
if (-not $nodeCmd) {
  $nodeCmd = (Get-Command node -ErrorAction SilentlyContinue).Source
}
if (-not $nodeCmd) {
  Write-Host "未找到 node，请确认 Node.js (>=18) 已安装并加入 PATH，或设置环境变量 MODELHUB_NODE_PATH。" -ForegroundColor Red
  Read-Host "按回车退出"
  exit 1
}

# 彻底静默无窗口后台拉起服务（不占任务栏窗口，关掉浏览器网页也绝不断开网关）
$env:MODELHUB_HOST = $BindHost
$env:MODELHUB_PORT = "$Port"
$env:MODELHUB_NODE_PATH = $nodeCmd
$silentVbs = Join-Path $PSScriptRoot "launch-modelhub-silent.vbs"

if (Test-Path $silentVbs) {
  Start-Process -FilePath "wscript.exe" -ArgumentList @("//nologo", $silentVbs) -WorkingDirectory $RepoRoot
} else {
  $ensureScript = Join-Path $PSScriptRoot "ensure-modelhub.mjs"
  Start-Process -FilePath $nodeCmd `
    -ArgumentList @($ensureScript, "--quiet") `
    -WorkingDirectory $RepoRoot `
    -WindowStyle Hidden
}

# 最多再确认等待 6 秒直到端口就绪
for ($i = 0; $i -lt 24; $i++) {
  if (Test-ModelHubReady) { break }
  Start-Sleep -Milliseconds 250
}

if (-not $NoBrowser) {
  Start-Process $Url
}
