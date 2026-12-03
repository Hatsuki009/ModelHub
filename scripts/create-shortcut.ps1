# 在当前用户桌面创建「ModelHub 网关」一键启动快捷方式 (.lnk)
param(
  [string]$ShortcutName = "ModelHub 网关"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$LaunchScript = Join-Path $PSScriptRoot "launch-modelhub.ps1"
$Desktop = [Environment]::GetFolderPath("Desktop")
$LinkPath = Join-Path $Desktop "${ShortcutName}.lnk"

$WshShell = New-Object -ComObject WScript.Shell
$Shortcut = $WshShell.CreateShortcut($LinkPath)
$Shortcut.TargetPath = "powershell.exe"
$Shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$LaunchScript`""
$Shortcut.WorkingDirectory = $RepoRoot
$Shortcut.Description = "启动并打开 ModelHub 本地模型 API 管理器（无黑框后台常驻，http://127.0.0.1:3738）"
$Shortcut.WindowStyle = 7
$Shortcut.IconLocation = "$env:SystemRoot\System32\shell32.dll,13"
$Shortcut.Save()

Write-Host "已创建桌面快捷方式: $LinkPath" -ForegroundColor Green
