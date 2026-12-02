' Runs a command line with no console window (window style 0), not waiting.
' Usage: wscript.exe run-hidden.vbs "C:\path\to.cmd" [args...]
Dim sh, i, cmd
Set sh = CreateObject("WScript.Shell")
cmd = ""
For i = 0 To WScript.Arguments.Count - 1
  cmd = cmd & """" & WScript.Arguments(i) & """ "
Next
sh.Run Trim(cmd), 0, False
