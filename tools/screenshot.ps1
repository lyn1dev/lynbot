# Capture the screen (or copy the current wallpaper) to a PNG and print its path.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File tools/screenshot.ps1 [-Screen all|primary|<n>] [-Wallpaper] [-Out path]
#   -Screen all       every monitor stitched together (default)
#   -Screen primary   main monitor only; a number picks that monitor (0-based)
#   -Wallpaper        copy the current desktop wallpaper image instead
param(
    [string]$Screen = "all",
    [switch]$Wallpaper,
    [string]$Out
)
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$scratch = Join-Path $root "scratch"
New-Item -ItemType Directory -Force $scratch | Out-Null
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"

if ($Wallpaper) {
    $path = (Get-ItemProperty "HKCU:\Control Panel\Desktop").WallPaper
    if (-not $path -or -not (Test-Path $path)) {
        $path = Join-Path $env:APPDATA "Microsoft\Windows\Themes\TranscodedWallpaper"
    }
    if (-not (Test-Path $path)) { throw "No wallpaper file found (solid color or slideshow from an unavailable folder?)" }
    $ext = [IO.Path]::GetExtension($path); if (-not $ext) { $ext = ".jpg" }
    if (-not $Out) { $Out = Join-Path $scratch "wallpaper-$stamp$ext" }
    Copy-Item $path $Out -Force
    Write-Output (Resolve-Path $Out).Path
    exit 0
}

# Capture real pixels on scaled (high-DPI) displays.
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class Dpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }'
[Dpi]::SetProcessDPIAware() | Out-Null
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

$screens = [System.Windows.Forms.Screen]::AllScreens
if ($Screen -eq "all") {
    $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
} elseif ($Screen -eq "primary") {
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
} else {
    $bounds = $screens[[int]$Screen].Bounds
}
$bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bmp.Size)
if (-not $Out) { $Out = Join-Path $scratch "screenshot-$stamp.png" }
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output (Resolve-Path $Out).Path
