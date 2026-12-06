' ModelHub silent background launcher (SW_HIDE = 0, no console window, idempotent)
Option Explicit

Dim fso, shell, scriptDir, repoRoot, binEntry, dataDir, logFile, host, port, nodeExe, healthUrl, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
repoRoot = fso.GetParentFolderName(scriptDir)
binEntry = fso.BuildPath(fso.BuildPath(repoRoot, "bin"), "modelhub.mjs")

host = shell.ExpandEnvironmentStrings("%MODELHUB_HOST%")
If host = "" Or host = "%MODELHUB_HOST%" Then host = "127.0.0.1"

port = shell.ExpandEnvironmentStrings("%MODELHUB_PORT%")
If port = "" Or port = "%MODELHUB_PORT%" Then port = "3738"

dataDir = shell.ExpandEnvironmentStrings("%MODELHUB_DATA_DIR%")
If dataDir = "" Or dataDir = "%MODELHUB_DATA_DIR%" Then
  dataDir = fso.BuildPath(repoRoot, "data")
End If
If Not fso.FolderExists(dataDir) Then
  On Error Resume Next
  fso.CreateFolder dataDir
  On Error GoTo 0
End If
logFile = fso.BuildPath(dataDir, "modelhub.log")

Function IsReady(url)
  On Error Resume Next
  Dim xhr, ok
  ok = False
  Set xhr = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  If Err.Number <> 0 Then
    Err.Clear
    Set xhr = CreateObject("WinHttp.WinHttpRequest.5.1")
  End If
  If Err.Number = 0 Then
    xhr.SetTimeouts 800, 800, 800, 800
    xhr.Open "GET", url, False
    xhr.Send
    If Err.Number = 0 Then
      If xhr.Status = 200 Then ok = True
    End If
  End If
  IsReady = ok
  On Error GoTo 0
End Function

healthUrl = "http://" & host & ":" & port & "/api/health"
If IsReady(healthUrl) Then WScript.Quit 0

nodeExe = shell.ExpandEnvironmentStrings("%MODELHUB_NODE_PATH%")
If nodeExe = "" Or nodeExe = "%MODELHUB_NODE_PATH%" Or Not fso.FileExists(nodeExe) Then
  nodeExe = "node.exe"
End If

shell.CurrentDirectory = repoRoot
cmd = "cmd.exe /c """"" & nodeExe & """ """ & binEntry & """ --host " & host & " --port " & port & " --no-open >> """ & logFile & """ 2>&1"""
shell.Run cmd, 0, False
