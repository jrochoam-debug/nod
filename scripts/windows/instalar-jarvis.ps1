#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $RepoRoot

Write-Host '=== Instalador automático de Nod + JARVIS para Windows ===' -ForegroundColor Cyan
Write-Host "Carpeta del proyecto: $RepoRoot"

# 1. Validar que la carpeta NO esté en Escritorio, Documentos ni carpetas sincronizadas en la nube
$forbiddenPatterns = @(
  '\\Desktop(\\|$)',
  '\\Escritorio(\\|$)',
  '\\Documents(\\|$)',
  '\\Documentos(\\|$)',
  '\\OneDrive',
  '\\Dropbox(\\|$)',
  '\\iCloudDrive(\\|$)'
)
foreach ($pattern in $forbiddenPatterns) {
  if ($RepoRoot -match $pattern) {
    Write-Host ''
    Write-Host 'ERROR: No instales Nod dentro de Escritorio, Documentos, OneDrive, Dropbox ni iCloud.' -ForegroundColor Red
    Write-Host "Mueve o clona el repositorio en: $env:USERPROFILE\Proyectos\nod" -ForegroundColor Yellow
    exit 1
  }
}

# 2. Revisar requisitos (sin tocar memoria ni configuración de Docker Desktop)
$missing = @()

# Node.js >= 24.21.0
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  $missing += 'Node.js 24.21.0 o más reciente -> https://nodejs.org/'
} else {
  $rawVersion = (& node --version).Trim().TrimStart('v')
  $parsed = [version]$rawVersion
  if ($parsed -lt [version]'24.21.0') {
    $missing += "Node.js 24.21.0 o más reciente (tienes v$rawVersion) -> https://nodejs.org/"
  } else {
    Write-Host "[OK] Node.js v$rawVersion" -ForegroundColor Green
  }
}

# Git
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  $missing += 'Git para Windows -> https://git-scm.com/download/win'
} else {
  $gitVer = (& git --version).Trim()
  Write-Host "[OK] $gitVer" -ForegroundColor Green
}

# pnpm 10.34.5 vía corepack enable (con respaldo automático en Node 25/26)
if ($nodeCmd) {
  $env:COREPACK_ENABLE_DOWNLOAD_PROMPT = '0'
  $npmGlobalBin = Join-Path $env:APPDATA 'npm'
  if ((Test-Path $npmGlobalBin) -and ($env:Path -notlike "*$npmGlobalBin*")) {
    $env:Path = "$npmGlobalBin;$env:Path"
  }
  $pnpmReady = $false
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    Write-Host 'Verificando pnpm 10.34.5...' -ForegroundColor Cyan
    if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
      if (Get-Command corepack -ErrorAction SilentlyContinue) {
        Write-Host 'Activando pnpm 10.34.5 con corepack...' -ForegroundColor Yellow
        & cmd /c "corepack enable && corepack prepare pnpm@10.34.5 --activate"
      }
    }
    if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
      Write-Host 'Instalando pnpm 10.34.5 automáticamente (verás el progreso aquí)...' -ForegroundColor Yellow
      & cmd /c "npm install -g pnpm@10.34.5 --no-audit --no-fund"
      if ((Test-Path $npmGlobalBin) -and ($env:Path -notlike "*$npmGlobalBin*")) {
        $env:Path = "$npmGlobalBin;$env:Path"
      }
    }
    $pnpmVer = ((& cmd /c "pnpm --version" 2>$null) -join '').Trim()
    if ($pnpmVer) {
      $pnpmReady = $true
      if ($pnpmVer -eq '10.34.5') {
        Write-Host "[OK] pnpm $pnpmVer" -ForegroundColor Green
      } else {
        Write-Host "[AVISO] pnpm detectado: $pnpmVer (esperado 10.34.5)." -ForegroundColor Yellow
      }
    }
  } finally {
    $ErrorActionPreference = $prevEap
  }
  if (-not $pnpmReady) {
    $missing += 'pnpm 10.34.5 (ejecuta "npm install -g pnpm@10.34.5" en PowerShell)'
  }
}

# Docker Desktop abierto con Compose v2+ y Buildx (NO se modifica la memoria de Docker)
$dockerCmd = Get-Command docker -ErrorAction SilentlyContinue
if (-not $dockerCmd) {
  $missing += 'Docker Desktop con Compose v2 y Buildx -> https://www.docker.com/products/docker-desktop/'
} else {
  $dockerRunning = $false
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { $dockerRunning = $true }
    if (-not $dockerRunning) {
      $missing += 'Docker Desktop debe estar abierto y listo antes de continuar -> https://www.docker.com/products/docker-desktop/'
    } else {
      $composeOut = ((& docker compose version 2>$null) -join ' ').Trim()
      $buildxOut = ((& docker buildx version 2>$null) -join ' ').Trim()
      if ($composeOut -notmatch 'v?([2-9]|\d{2,})\.') {
        $missing += 'Docker Compose v2+ -> actualiza Docker Desktop en https://www.docker.com/products/docker-desktop/'
      } else {
        Write-Host "[OK] $composeOut" -ForegroundColor Green
      }
      if (-not $buildxOut) {
        $missing += 'Docker Buildx -> actualiza Docker Desktop en https://www.docker.com/products/docker-desktop/'
      } else {
        Write-Host "[OK] $buildxOut" -ForegroundColor Green
      }
    }
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

if ($missing.Count -gt 0) {
  Write-Host ''
  Write-Host 'Faltan requisitos antes de arrancar Nod:' -ForegroundColor Red
  foreach ($item in $missing) {
    Write-Host "  - $item" -ForegroundColor Yellow
  }
  exit 1
}

# 3. Crear NOD_VAULT_KEY en .env según la documentación oficial de Nod para Windows
$envPath = Join-Path $RepoRoot '.env'
$envContent = if (Test-Path $envPath) { Get-Content $envPath -Raw } else { '' }
if ($envContent -notmatch '(?m)^NOD_VAULT_KEY=.+$') {
  $vaultKey = (& node -e "console.log(require('crypto').randomBytes(32).toString('base64'))").Trim()
  $line = "NOD_VAULT_KEY=$vaultKey"
  if ($envContent -and -not $envContent.EndsWith("`n")) {
    $envContent += "`r`n"
  }
  Set-Content -Path $envPath -Value ($envContent + $line + "`r`n") -Encoding UTF8
  Write-Host '[OK] Se creó NOD_VAULT_KEY en .env.' -ForegroundColor Green
  Write-Host 'IMPORTANTE (respaldo): guarda una copia de .env (o de NOD_VAULT_KEY) en tu gestor de contraseñas (ej. Bitwarden/1Password) o en una memoria USB cifrada fuera de OneDrive. Sin esa llave no se podrán leer tus credenciales del Baúl.' -ForegroundColor Yellow
} else {
  Write-Host '[OK] .env ya tiene NOD_VAULT_KEY configurada (no se sobrescribió).' -ForegroundColor Green
}

# 4. Crear accesos directos de Escritorio y Menú Inicio
$shortcutScript = Join-Path $PSScriptRoot 'crear-accesos-directos.ps1'
if (Test-Path $shortcutScript) {
  & $shortcutScript
}

# 5. Liberar el puerto 4310 si había una versión anterior de Nod corriendo
$oldListeners = New-Object 'System.Collections.Generic.HashSet[int]'
try {
  $conns = Get-NetTCPConnection -LocalPort 4310 -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    if ($c.OwningProcess -gt 0 -and $c.OwningProcess -ne $PID) {
      [void]$oldListeners.Add([int]$c.OwningProcess)
    }
  }
} catch {}
if ($oldListeners.Count -eq 0) {
  try {
    $netLines = & netstat -ano 2>$null | Select-String -Pattern ':4310\s+.*LISTENING\s+(\d+)'
    foreach ($m in $netLines) {
      if ($m.Matches.Count -gt 0) {
        $procId = [int]$m.Matches[0].Groups[1].Value
        if ($procId -gt 0 -and $procId -ne $PID) {
          [void]$oldListeners.Add($procId)
        }
      }
    }
  } catch {}
}
if ($oldListeners.Count -gt 0) {
  Write-Host 'Deteniendo instancia anterior de Nod en el puerto 4310 antes de reiniciar...' -ForegroundColor Yellow
  foreach ($oldPid in $oldListeners) {
    try { & taskkill /PID $oldPid /T /F 2>$null | Out-Null } catch {}
    try { Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue } catch {}
  }
  for ($i = 0; $i -lt 10; $i++) {
    $stillBusy = Get-NetTCPConnection -LocalPort 4310 -State Listen -ErrorAction SilentlyContinue
    if (-not $stillBusy) { break }
    Start-Sleep -Milliseconds 500
  }
}

# 6. Arrancar Nod con pnpm start, registrar log ocultando #access= y copiar enlace al portapapeles
$logDir = Join-Path $RepoRoot '.local\logs'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$logFile = Join-Path $logDir 'nod-server.log'

Write-Host ''
Write-Host 'Iniciando Nod con "pnpm start"...' -ForegroundColor Cyan
Write-Host 'La primera vez tarda unos 20 minutos mientras construye y levanta los 4 contenedores Docker.' -ForegroundColor Yellow
Write-Host "Registro del servidor (llave oculta): $logFile"

$accessLinkCaptured = $null
$serverReady = $false

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = 'cmd.exe'
$psi.Arguments = '/c pnpm start 2>&1'
$psi.WorkingDirectory = $RepoRoot
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $false
$psi.CreateNoWindow = $false

$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi
[void]$proc.Start()

$logWriter = [System.IO.StreamWriter]::new($logFile, $true, [System.Text.Encoding]::UTF8)
$logWriter.AutoFlush = $true

function Write-MaskedLine([string]$line) {
  if ($null -eq $line) { return }
  if ($line -match '(http://(?:localhost|127\.0\.0\.1):4310/#access=[A-Za-z0-9_-]+)') {
    $script:accessLinkCaptured = $Matches[1]
    $masked = $line -replace '#access=[A-Za-z0-9_-]+', '#access=[OCULTO]'
    $logWriter.WriteLine($masked)
    Write-Host $masked
    return
  }
  $masked = $line -replace '#access=[A-Za-z0-9_-]+', '#access=[OCULTO]'
  $logWriter.WriteLine($masked)
  Write-Host $masked
}

$deadline = (Get-Date).AddMinutes(35)
$nextProbe = (Get-Date).AddSeconds(3)
$readTask = $proc.StandardOutput.ReadLineAsync()

while ((Get-Date) -lt $deadline) {
  if ($readTask.Wait(400)) {
    $line = $readTask.Result
    if ($null -ne $line) {
      Write-MaskedLine $line
      $readTask = $proc.StandardOutput.ReadLineAsync()
      continue
    }
    if ($proc.HasExited) { break }
  }

  if ((Get-Date) -ge $nextProbe) {
    $nextProbe = (Get-Date).AddSeconds(2)
    try {
      $resp = Invoke-WebRequest -Uri 'http://localhost:4310/api/jarvis/launcher-status' -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
      if ($resp.StatusCode -eq 200) {
        $serverReady = $true
        break
      }
    } catch {}
  }

  if ($proc.HasExited -and $readTask.IsCompleted -and $null -eq $readTask.Result) {
    break
  }
}

$logWriter.Close()

if (-not $serverReady) {
  Write-Host 'Nod no respondió en http://localhost:4310 dentro del tiempo esperado. Revisa .local\logs\nod-server.log.' -ForegroundColor Red
  exit 1
}

# Si no se capturó en stdout, leer .local\access-key en memoria sin imprimirlo
if (-not $accessLinkCaptured) {
  $keyPath = Join-Path $RepoRoot '.local\access-key'
  if (Test-Path $keyPath) {
    $rawKey = (Get-Content $keyPath -Raw).Trim()
    if ($rawKey) {
      $accessLinkCaptured = "http://localhost:4310/#access=$rawKey"
    }
  }
}

if ($accessLinkCaptured) {
  Set-Clipboard -Value $accessLinkCaptured
  Write-Host ''
  Write-Host '[LISTO] Nod está corriendo en http://localhost:4310 y el enlace de acceso (#access=...) ya quedó copiado en tu portapapeles (sin mostrarse en pantalla).' -ForegroundColor Green
  Write-Host 'Pégalo ahora en la barra de direcciones de Chrome para iniciar sesión una sola vez. Después podrás abrir JARVIS directo desde el acceso directo o con Ctrl + Alt + J.' -ForegroundColor Cyan
} else {
  Write-Host '[LISTO] Nod respondió en http://localhost:4310.' -ForegroundColor Green
}
