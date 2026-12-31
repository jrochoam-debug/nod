#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'SilentlyContinue'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $RepoRoot

Write-Host 'Deteniendo Nod y los contenedores Docker (sin borrar datos)...' -ForegroundColor Cyan

# 1. Detener cualquier proceso que esté usando el puerto 4310 (Nod)
$pidsToStop = New-Object 'System.Collections.Generic.HashSet[int]'

try {
  $conns = Get-NetTCPConnection -LocalPort 4310 -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    if ($c.OwningProcess -gt 0 -and $c.OwningProcess -ne $PID) {
      [void]$pidsToStop.Add([int]$c.OwningProcess)
    }
  }
} catch {}

if ($pidsToStop.Count -eq 0) {
  try {
    $netLines = & netstat -ano 2>$null | Select-String -Pattern ':4310\s+.*LISTENING\s+(\d+)'
    foreach ($m in $netLines) {
      if ($m.Matches.Count -gt 0) {
        $procId = [int]$m.Matches[0].Groups[1].Value
        if ($procId -gt 0 -and $procId -ne $PID) {
          [void]$pidsToStop.Add($procId)
        }
      }
    }
  } catch {}
}

# Incluir procesos de Nod/Node asociados a esta carpeta (sin tocar este script)
$escapedRoot = [Regex]::Escape($RepoRoot)
$allProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
$ancestorIds = New-Object 'System.Collections.Generic.HashSet[int]'
$currId = $PID
while ($currId -gt 0 -and $ancestorIds.Add($currId)) {
  $parentProc = $allProcs | Where-Object { $_.ProcessId -eq $currId } | Select-Object -First 1
  if ($parentProc -and $parentProc.ParentProcessId -gt 0) {
    $currId = [int]$parentProc.ParentProcessId
  } else {
    break
  }
}

foreach ($p in $allProcs) {
  $id = [int]$p.ProcessId
  if ($ancestorIds.Contains($id)) { continue }
  $cmd = if ($p.CommandLine) { $p.CommandLine } else { '' }
  $isNodServer =
    ($p.Name -match '^node\.exe$' -and ($cmd -match $escapedRoot -or $cmd -match 'scripts[\\/]start\.mjs' -or $cmd -match 'src[\\/]server[\\/]index\.ts' -or $cmd -match 'dist[\\/]server[\\/]index\.js')) -or
    ($p.Name -match '^(powershell|pwsh|cmd)\.exe$' -and ($cmd -match 'pnpm start' -or $cmd -match 'scripts[\\/]start\.mjs'))
  if ($isNodServer) {
    [void]$pidsToStop.Add($id)
  }
}

foreach ($targetId in $pidsToStop) {
  if ($ancestorIds.Contains($targetId)) { continue }
  try {
    & taskkill /PID $targetId /T /F 2>$null | Out-Null
  } catch {}
  try {
    Stop-Process -Id $targetId -Force -ErrorAction SilentlyContinue
  } catch {}
}

# Esperar hasta 5 s a que el puerto 4310 quede libre
for ($i = 0; $i -lt 10; $i++) {
  $busy = Get-NetTCPConnection -LocalPort 4310 -State Listen -ErrorAction SilentlyContinue
  if (-not $busy) { break }
  Start-Sleep -Milliseconds 500
}

# 2. Detener contenedores sin borrar volúmenes ni datos
if (Get-Command docker -ErrorAction SilentlyContinue) {
  & docker compose stop 2>$null | Out-Null
}

Write-Host '[OK] JARVIS y Nod se detuvieron de forma segura sin borrar datos.' -ForegroundColor Green
