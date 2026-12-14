# Registers a logon task that runs lynbot hidden in the background, then starts it now.
$script = Join-Path $PSScriptRoot "start-bot.ps1"
$action = New-ScheduledTaskAction -Execute "powershell.exe" `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`"" `
    -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName "lynbot" -Action $action -Trigger $trigger -Settings $settings `
    -Description "Discord bot that drives T3 Code" -Force | Out-Null
Start-ScheduledTask -TaskName "lynbot"
Write-Output "lynbot installed and started. Logs: $(Join-Path $PSScriptRoot 'bot.log')"
