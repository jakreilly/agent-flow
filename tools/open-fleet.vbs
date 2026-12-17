' Opens the Agent Flow fleet view in the default browser. Run by wscript, so no window shows.
'   wscript.exe open-fleet.vbs [tailnet-host] [port]
' With a tailnet host (e.g. pcname.tailnet.ts.net) it opens https://<host>:<port>/fleet,
' otherwise http://127.0.0.1:<port>/fleet. If %USERPROFILE%\.secrets\fleet-view.token
' exists, the token is read from it at run time and added to the link; it is never
' printed or written anywhere.
Option Explicit
Dim sh, fso, host, port, url, tokenFile, f, t
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
host = "" : port = "4321"
If WScript.Arguments.Count > 0 Then host = WScript.Arguments(0)
If WScript.Arguments.Count > 1 Then port = WScript.Arguments(1)
If host <> "" Then
  url = "https://" & host & ":" & port & "/fleet"
Else
  url = "http://127.0.0.1:" & port & "/fleet"
End If
tokenFile = sh.ExpandEnvironmentStrings("%USERPROFILE%") & "\.secrets\fleet-view.token"
If fso.FileExists(tokenFile) Then
  Set f = fso.OpenTextFile(tokenFile, 1)
  t = Trim(Replace(Replace(f.ReadAll, vbCr, ""), vbLf, ""))
  f.Close
  If t <> "" Then url = url & "?t=" & t
End If
sh.Run url
