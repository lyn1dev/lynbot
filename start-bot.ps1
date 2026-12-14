# Keeps lynbot running: restarts it if it crashes. Output goes to bot.log.
$ErrorActionPreference = "Continue"
Set-Location -LiteralPath $PSScriptRoot
$log = Join-Path $PSScriptRoot "bot.log"
while ($true) {
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 5MB) { Move-Item $log "$log.old" -Force }
    Add-Content $log "`n=== start $(Get-Date -Format s) ==="
    cmd /c "node bot.ts >> `"$log`" 2>&1"
    Add-Content $log "=== exited ($LASTEXITCODE) $(Get-Date -Format s), restarting in 10s ==="
    Start-Sleep -Seconds 10
}

