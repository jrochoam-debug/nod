#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$StartScript = Join-Path $PSScriptRoot 'iniciar-jarvis.ps1'
$StopScript = Join-Path $PSScriptRoot 'apagar-jarvis.ps1'

$WshShell = New-Object -ComObject WScript.Shell
$DesktopDir = [Environment]::GetFolderPath('Desktop')
$StartMenuDir = Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs'

function New-JarvisShortcut {
  param(
    [string]$Path,
    [string]$ScriptPath,
    [string]$Description,
    [string]$Hotkey = ''
  )
  $shortcut = $WshShell.CreateShortcut($Path)
  $shortcut.TargetPath = 'powershell.exe'
  $shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$ScriptPath`""
  $shortcut.WorkingDirectory = $RepoRoot
  $shortcut.Description = $Description
  $shortcut.WindowStyle = 7
  if ($Hotkey) {
    $shortcut.Hotkey = $Hotkey
  }
  $shortcut.Save()
}

# Acceso directo «JARVIS» en Escritorio y Menú Inicio con Ctrl + Alt + J
New-JarvisShortcut `
  -Path (Join-Path $DesktopDir 'JARVIS.lnk') `
  -ScriptPath $StartScript `
  -Description 'Abre Docker Desktop, arranca Nod y abre JARVIS en Chrome' `
  -Hotkey 'Ctrl+Alt+J'

New-JarvisShortcut `
  -Path (Join-Path $StartMenuDir 'JARVIS.lnk') `
  -ScriptPath $StartScript `
  -Description 'Abre Docker Desktop, arranca Nod y abre JARVIS en Chrome' `
  -Hotkey 'Ctrl+Alt+J'

# Acceso directo «Apagar JARVIS» en Escritorio y Menú Inicio
New-JarvisShortcut `
  -Path (Join-Path $DesktopDir 'Apagar JARVIS.lnk') `
  -ScriptPath $StopScript `
  -Description 'Detiene Nod y los contenedores Docker sin borrar datos'

New-JarvisShortcut `
  -Path (Join-Path $StartMenuDir 'Apagar JARVIS.lnk') `
  -ScriptPath $StopScript `
  -Description 'Detiene Nod y los contenedores Docker sin borrar datos'

Write-Host '[OK] Accesos directos «JARVIS» (Ctrl + Alt + J) y «Apagar JARVIS» creados en Escritorio y Menú Inicio.' -ForegroundColor Green
