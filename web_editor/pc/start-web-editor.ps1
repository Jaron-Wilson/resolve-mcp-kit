# Starts the web editor connector hidden, in the signed-in user's desktop session (Resolve's scripting and a
# headless Resolve need that session; an ssh session is not it). A one-shot scheduled task with no trigger runs
# run-hidden.vbs, which runs run-connector.cmd with no window; the task is removed again right away.
#   powershell -ExecutionPolicy Bypass -File start-web-editor.ps1 [-Launcher <path to run-hidden.vbs>]
param([string]$Launcher = "")
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Launcher) { $Launcher = Join-Path $here "run-hidden.vbs" }
$cmd = Join-Path $here "run-connector.cmd"
$task = "WebEditorConnectorStart"
if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $task -Confirm:$false }
$a = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$Launcher`" `"$cmd`"" -WorkingDirectory $here
$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
Register-ScheduledTask -TaskName $task -Action $a -Settings $s | Out-Null
Start-ScheduledTask -TaskName $task
Start-Sleep 4
Unregister-ScheduledTask -TaskName $task -Confirm:$false
Write-Output "started"
