#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'SilentlyContinue'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $RepoRoot

Write-Host 'Deteniendo Nod y los contenedores Docker (sin borrar datos)...' -ForegroundColor Cyan

# 1. Detener procesos de Nod/Node asociados a esta carpeta
$escapedRoot = [Regex]::Escape($RepoRoot)
$procs = Get-CimInstance Win32_Process | Where-Object {
  ($_.Name -match '^(node|powershell|pwsh|cmd)\.exe$') -and
  ($_.CommandLine -match $escapedRoot -or $_.CommandLine -match 'scripts[\\/]start\.mjs' -or $_.CommandLine -match 'src[\\/]server[\\/]index\.ts') -and
  ($_.ProcessId -ne $PID)
}
foreach ($p in $procs) {
  try {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  } catch {}
}

# 2. Detener contenedores sin borrar volúmenes ni datos
if (Get-Command docker -ErrorAction SilentlyContinue) {
  & docker compose stop 2>$null | Out-Null
}

Write-Host '[OK] JARVIS y Nod se detuvieron de forma segura sin borrar datos.' -ForegroundColor Green
