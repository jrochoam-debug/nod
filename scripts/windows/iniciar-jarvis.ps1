#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'SilentlyContinue'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $RepoRoot

function Test-NodReady {
  try {
    $res = Invoke-RestMethod -Uri 'http://localhost:4310/api/jarvis/launcher-status' -TimeoutSec 2 -ErrorAction Stop
    return $res
  } catch {
    return $null
  }
}

function Focus-ChromeJarvisWindow {
  Add-Type @"
using System;
using System.Runtime.InteropServices;
public class JarvisWin32 {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
  $chromeProcs = Get-Process chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
  $target = $chromeProcs | Where-Object { $_.MainWindowTitle -match 'JARVIS|Nod' } | Select-Object -First 1
  if (-not $target) {
    $target = $chromeProcs | Select-Object -First 1
  }
  if ($target) {
    [JarvisWin32]::ShowWindow($target.MainWindowHandle, 9) | Out-Null
    [JarvisWin32]::SetForegroundWindow($target.MainWindowHandle) | Out-Null
    return $true
  }
  return $false
}

function Find-ChromeExe {
  $candidates = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
  )
  foreach ($candidate in $candidates) {
    if (Test-Path $candidate) { return $candidate }
  }
  $cmd = Get-Command chrome -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

# 1. Abrir Docker Desktop si está cerrado (sin tocar sus ajustes de memoria)
$dockerReady = $false
& docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
if ($LASTEXITCODE -eq 0) {
  $dockerReady = $true
} else {
  $dockerDesktop = "$env:ProgramFiles\Docker\Docker\Docker Desktop.exe"
  if (Test-Path $dockerDesktop) {
    Start-Process -FilePath $dockerDesktop
    $dockerDeadline = (Get-Date).AddMinutes(4)
    while ((Get-Date) -lt $dockerDeadline) {
      Start-Sleep -Seconds 2
      & docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
      if ($LASTEXITCODE -eq 0) {
        $dockerReady = $true
        break
      }
    }
  }
}

# 2. Arrancar Nod en segundo plano desde su carpeta si aún no está respondiendo
$status = Test-NodReady
if (-not $status) {
  $logDir = Join-Path $RepoRoot '.local\logs'
  New-Item -ItemType Directory -Path $logDir -Force | Out-Null
  $logFile = Join-Path $logDir 'nod-server.log'

  $runner = @"
Set-Location '$RepoRoot'
& pnpm start 2>&1 | ForEach-Object {
  (`$_ -replace '#access=[A-Za-z0-9_-]+', '#access=[OCULTO]') | Out-File -FilePath '$logFile' -Append -Encoding UTF8
}
"@
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($runner))
  Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', $encoded) -WorkingDirectory $RepoRoot -WindowStyle Hidden

  $serverDeadline = (Get-Date).AddMinutes(5)
  while ((Get-Date) -lt $serverDeadline) {
    Start-Sleep -Seconds 2
    $status = Test-NodReady
    if ($status) { break }
  }
}

# 3. Preguntar al servidor si ya hay un JARVIS abierto: si sí, traer Chrome al frente sin abrir otra ventana
if ($status -and $status.active -eq $true) {
  if (Focus-ChromeJarvisWindow) {
    exit 0
  }
}

# 4. Abrir http://localhost:4310/jarvis en una ventana de app de Chrome
$chrome = Find-ChromeExe
if ($chrome) {
  Start-Process -FilePath $chrome -ArgumentList '--app=http://localhost:4310/jarvis'
} else {
  Start-Process 'http://localhost:4310/jarvis'
}
