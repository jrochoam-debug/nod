#Requires -Version 5.1
$ErrorActionPreference = 'Stop'

function Refresh-SessionPath {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user = [Environment]::GetEnvironmentVariable('Path', 'User')
  $extras = @(
    'C:\Program Files\Git\cmd',
    'C:\Program Files\nodejs',
    'C:\Program Files\Docker\Docker\resources\bin'
  ) | Where-Object { Test-Path $_ }
  $parts = @($machine, $user) + $extras | Where-Object { $_ }
  $env:Path = ($parts -join ';')
}

function Test-NodeReady {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { return $false }
  try {
    $raw = (& node --version).Trim().TrimStart('v')
    return ([version]$raw -ge [version]'24.21.0')
  } catch {
    return $false
  }
}

function Install-PackageViaWinget {
  param(
    [Parameter(Mandatory = $true)][string]$Id,
    [Parameter(Mandatory = $true)][string]$Label,
    [Parameter(Mandatory = $true)][string]$FallbackUrl
  )
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    throw "No se encontró 'winget' en este Windows para instalar $Label automáticamente. Descárgalo desde $FallbackUrl y vuelve a ejecutar este instalador."
  }
  Write-Host "Instalando $Label con winget (puede tardar unos minutos)..." -ForegroundColor Cyan
  & winget install --id $Id -e --source winget --accept-package-agreements --accept-source-agreements
  Refresh-SessionPath
}

try {
  Write-Host '============================================================' -ForegroundColor Cyan
  Write-Host '  Instalador automático de Nod + JARVIS para Windows' -ForegroundColor Cyan
  Write-Host '============================================================' -ForegroundColor Cyan
  Write-Host ''

  Refresh-SessionPath
  $dockerInstalledNow = $false

  # 1. Git
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Host '[1/5] Falta Git. Instalando automáticamente...' -ForegroundColor Yellow
    Install-PackageViaWinget -Id 'Git.Git' -Label 'Git' -FallbackUrl 'https://git-scm.com/download/win'
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
      throw 'Git se instaló pero aún no aparece en PATH. Cierra esta ventana y vuelve a ejecutar el comando, o instálalo desde https://git-scm.com/download/win.'
    }
  }
  Write-Host "[1/5] OK: $((& git --version).Trim())" -ForegroundColor Green

  # 2. Node.js 24.21+
  if (-not (Test-NodeReady)) {
    Write-Host '[2/5] Falta Node.js 24.21+. Instalando automáticamente...' -ForegroundColor Yellow
    Install-PackageViaWinget -Id 'OpenJS.NodeJS' -Label 'Node.js 24+' -FallbackUrl 'https://nodejs.org/'
    if (-not (Test-NodeReady)) {
      throw 'Node.js 24.21+ aún no aparece activo. Cierra esta ventana y vuelve a ejecutar el comando, o instálalo desde https://nodejs.org/.'
    }
  }
  Write-Host "[2/5] OK: Node.js $((& node --version).Trim())" -ForegroundColor Green

  # 3. Docker Desktop (sin tocar ajustes ni memoria)
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Write-Host '[3/5] Falta Docker Desktop. Instalando automáticamente...' -ForegroundColor Yellow
    Install-PackageViaWinget -Id 'Docker.DockerDesktop' -Label 'Docker Desktop' -FallbackUrl 'https://www.docker.com/products/docker-desktop/'
    $dockerInstalledNow = $true
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
      Write-Host ''
      Write-Host 'Docker Desktop se acaba de instalar por primera vez.' -ForegroundColor Yellow
      Write-Host 'Reinicia Windows una sola vez, abre Docker Desktop y vuelve a ejecutar este mismo comando.' -ForegroundColor Cyan
      exit 0
    }
  }
  Write-Host '[3/5] OK: Docker Desktop instalado' -ForegroundColor Green

  # 4. Clonar o actualizar en C:\Users\<usuario>\Proyectos\nod
  $projectsDir = Join-Path $env:USERPROFILE 'Proyectos'
  $target = Join-Path $projectsDir 'nod'
  New-Item -ItemType Directory -Path $projectsDir -Force | Out-Null

  Write-Host "[4/5] Preparando Nod + JARVIS en $target..." -ForegroundColor Cyan
  if (Test-Path (Join-Path $target '.git')) {
    & git -C $target fetch origin jarvis
    & git -C $target checkout jarvis
    & git -C $target pull --ff-only origin jarvis
  } elseif (-not (Test-Path $target)) {
    & git clone -b jarvis https://github.com/jrochoam-debug/nod.git $target
    if ($LASTEXITCODE -ne 0) {
      throw 'No se pudo descargar el repositorio desde GitHub.'
    }
  }
  Write-Host "[4/5] OK: Código listo en $target" -ForegroundColor Green

  # 5. Verificar que Docker Desktop esté abierto y listo
  Write-Host '[5/5] Comprobando Docker Desktop...' -ForegroundColor Cyan
  $dockerReady = $false
  try {
    & docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { $dockerReady = $true }
  } catch {}

  if (-not $dockerReady) {
    $dockerExe = 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
    if (Test-Path $dockerExe) {
      Write-Host 'Abriendo Docker Desktop, espera un momento...' -ForegroundColor Yellow
      Start-Process -FilePath $dockerExe
    }
    for ($i = 0; $i -lt 30; $i++) {
      Start-Sleep -Seconds 3
      try {
        & docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) {
          $dockerReady = $true
          break
        }
      } catch {}
    }
  }

  if (-not $dockerReady) {
    Write-Host ''
    if ($dockerInstalledNow) {
      Write-Host 'Docker Desktop se acaba de instalar por primera vez.' -ForegroundColor Yellow
      Write-Host 'Reinicia tu computador una sola vez, abre Docker Desktop (acepta sus términos) y vuelve a ejecutar este mismo comando.' -ForegroundColor Cyan
    } else {
      Write-Host 'Docker Desktop todavía está iniciando o esperando que aceptes su ventana inicial.' -ForegroundColor Yellow
      Write-Host 'Abre Docker Desktop, espera a que aparezca listo ("Engine running") y vuelve a ejecutar este mismo comando.' -ForegroundColor Cyan
    }
    exit 0
  }

  Write-Host '[5/5] OK: Docker Desktop listo. Arrancando instalador de Nod + JARVIS...' -ForegroundColor Green
  Write-Host ''
  & (Join-Path $target 'scripts\windows\instalar-jarvis.ps1')
  if ($LASTEXITCODE -ne 0) {
    throw 'El instalador de Nod + JARVIS terminó con un error (revisa el mensaje arriba).'
  }
} catch {
  Write-Host ''
  Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host 'Copia este mensaje y envíalo en el chat para ayudarte de inmediato.' -ForegroundColor Yellow
} finally {
  Write-Host ''
  Read-Host 'Presiona Enter para cerrar esta ventana'
}
