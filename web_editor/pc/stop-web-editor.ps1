# Stops the web editor connector: asks it to quit a headless Resolve it started (never a Resolve someone opened),
# then ends the connector process (its pid is in <data>\connector.pid).
#   powershell -ExecutionPolicy Bypass -File stop-web-editor.ps1 -Data <data folder> [-Port 8972]
param([Parameter(Mandatory = $true)][string]$Data, [int]$Port = 8972)
try { Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/resolve/quit" -Headers @{ "X-Web-Editor" = "1" } -Body "{}" -ContentType "application/json" -TimeoutSec 60 | Out-Null } catch { }
$pidFile = Join-Path $Data "connector.pid"
if (Test-Path $pidFile) {
  $p = [int](Get-Content $pidFile)
  $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
  if ($proc -and $proc.ProcessName -like "python*") { Stop-Process -Id $p -Force; Write-Output "stopped $p" } else { Write-Output "not running" }
  Remove-Item $pidFile -ErrorAction SilentlyContinue
} else { Write-Output "no pid file" }
