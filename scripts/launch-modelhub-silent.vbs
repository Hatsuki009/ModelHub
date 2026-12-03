' ModelHub 静默后台启动脚本（无黑框、防重复启动，可用于 Windows 开机自启或伴随启动）
Option Explicit

Dim fso, shell, scriptDir, ensureScript, nodeExe, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
ensureScript = fso.BuildPath(scriptDir, "ensure-modelhub.mjs")

nodeExe = shell.ExpandEnvironmentStrings("%MODELHUB_NODE_PATH%")
If nodeExe = "" Or nodeExe = "%MODELHUB_NODE_PATH%" Or Not fso.FileExists(nodeExe) Then
  nodeExe = "node.exe"
End If

cmd = """" & nodeExe & """ """ & ensureScript & """ --quiet"
' 参数 0 = 隐藏窗口，False = 不阻塞调用方
shell.Run cmd, 0, False
