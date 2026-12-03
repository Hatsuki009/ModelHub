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

# 另起一个最小化窗口常驻跑网关服务，方便需要时查看日志或关闭
$proc = Start-Process -FilePath $nodeCmd `
  -ArgumentList @("bin/modelhub.mjs", "--host", $BindHost, "--port", "$Port", "--no-open") `
  -WorkingDirectory $RepoRoot `
  -WindowStyle Minimized `
  -PassThru

# 最多等待 6 秒直到端口就绪
for ($i = 0; $i -lt 24; $i++) {
  Start-Sleep -Milliseconds 250
  if (Test-ModelHubReady) { break }
}

if (-not $NoBrowser) {
  Start-Process $Url
}
