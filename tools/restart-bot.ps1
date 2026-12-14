# Restart lynbot so code changes take effect. Typechecks first, so a broken edit can't take the bot down.
# In-progress replies (including the one that ran this) resume after the restart.
$ErrorActionPreference = "Stop"
Set-Location -LiteralPath (Split-Path $PSScriptRoot -Parent)
$check = & npx tsc --noEmit 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Output "NOT restarting: typecheck failed. Fix these first:"
    Write-Output $check
    exit 1
}
$procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'bot\.ts' }
if (-not $procs) { Write-Output "Bot isn't running; start it with: Start-ScheduledTask -TaskName lynbot"; exit 1 }
$procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Write-Output "Restarting: the supervisor brings lynbot back in about 10 seconds. Check bot.log if it doesn't log in."
