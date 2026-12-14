Stop-ScheduledTask -TaskName "lynbot" -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*bot.ts*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Unregister-ScheduledTask -TaskName "lynbot" -Confirm:$false -ErrorAction SilentlyContinue
Write-Output "lynbot stopped and removed from startup."
