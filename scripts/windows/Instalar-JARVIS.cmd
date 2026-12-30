@echo off
chcp 65001 >nul
setlocal EnableExtensions

title Instalador de Nod + JARVIS
echo ============================================================
echo   Instalador automatico de Nod + JARVIS (un solo doble clic)
echo ============================================================
echo.

set "TARGET=%USERPROFILE%\Proyectos\nod"
set "DOCKER_INSTALLED_NOW=0"

:: Refrescar PATH inicial desde el registro de Windows
call :RefreshPath

:: 1. Instalar Git si falta
where git >nul 2>&1
if errorlevel 1 (
  echo [1/5] Instalando Git automaticamente...
  call :InstallWinget Git.Git "Git"
  if errorlevel 1 goto :EndError
  call :RefreshPath
  where git >nul 2>&1
  if errorlevel 1 (
    echo ERROR: Git no se detecto tras la instalacion. Descargalo en https://git-scm.com/download/win y vuelve a ejecutar este archivo.
    goto :EndError
  )
) else (
  echo [1/5] Git ya esta instalado.
)

:: 2. Instalar o actualizar Node.js 24.21+ si falta
call :CheckNodeVersion
if errorlevel 1 (
  echo [2/5] Instalando Node.js 24+ automaticamente...
  call :InstallWinget OpenJS.NodeJS "Node.js 24+"
  if errorlevel 1 goto :EndError
  call :RefreshPath
  call :CheckNodeVersion
  if errorlevel 1 (
    echo ERROR: Node.js 24.21+ no se detecto tras la instalacion. Descargalo en https://nodejs.org/ y vuelve a ejecutar este archivo.
    goto :EndError
  )
) else (
  echo [2/5] Node.js 24.21+ ya esta instalado.
)

:: 3. Instalar Docker Desktop si falta (sin tocar memoria ni configuracion)
where docker >nul 2>&1
if errorlevel 1 (
  echo [3/5] Instalando Docker Desktop automaticamente...
  call :InstallWinget Docker.DockerDesktop "Docker Desktop"
  if errorlevel 1 goto :EndError
  set "DOCKER_INSTALLED_NOW=1"
  call :RefreshPath
) else (
  echo [3/5] Docker Desktop ya esta instalado.
)

:: 4. Descargar o actualizar el repositorio Nod + JARVIS en C:\Users\<usuario>\Proyectos\nod
echo.
echo [4/5] Descargando Nod + JARVIS en "%TARGET%"...
if not exist "%USERPROFILE%\Proyectos" mkdir "%USERPROFILE%\Proyectos"

if exist "%TARGET%\.git" (
  git -C "%TARGET%" fetch origin jarvis
  git -C "%TARGET%" checkout jarvis
  git -C "%TARGET%" pull --ff-only origin jarvis
) else (
  if exist "%TARGET%" (
    echo AVISO: La carpeta "%TARGET%" ya existe sin Git. Se usara esa carpeta si contiene el proyecto.
  ) else (
    git clone -b jarvis https://github.com/jrochoam-debug/nod.git "%TARGET%"
    if errorlevel 1 (
      echo ERROR: No se pudo descargar el repositorio desde GitHub.
      goto :EndError
    )
  )
)

:: 5. Verificar que Docker Desktop este abierto y listo
echo.
echo [5/5] Comprobando Docker Desktop...
docker info >nul 2>&1
if errorlevel 1 (
  if exist "C:\Program Files\Docker\Docker\Docker Desktop.exe" (
    echo Abriendo Docker Desktop, espera un momento...
    start "" "C:\Program Files\Docker\Docker\Docker Desktop.exe"
  )
  set /a TRIES=0
  :WaitDocker
  set /a TRIES+=1
  docker info >nul 2>&1
  if not errorlevel 1 goto :DockerReady
  if %TRIES% GEQ 30 (
    echo.
    if "%DOCKER_INSTALLED_NOW%"=="1" (
      echo Docker Desktop se acaba de instalar por primera vez.
      echo Reinicia tu computador una sola vez, abre Docker Desktop y vuelve a darle doble clic a este archivo.
    ) else (
      echo Docker Desktop todavia esta iniciando o necesita que aceptes sus terminos en pantalla.
      echo Abre Docker Desktop, espera a que diga "Engine running" y vuelve a darle doble clic a este archivo.
    )
    goto :EndPause
  )
  timeout /t 3 /nobreak >nul
  goto :WaitDocker
)

:DockerReady
echo Docker Desktop esta listo. Iniciando instalacion y arranque de Nod + JARVIS...
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%TARGET%\scripts\windows\instalar-jarvis.ps1"
if errorlevel 1 goto :EndError

echo.
echo ============================================================
echo   PROCESO TERMINADO. Ya puedes pegar el enlace en Chrome.
echo ============================================================
goto :EndPause

:InstallWinget
where winget >nul 2>&1
if errorlevel 1 (
  echo ERROR: No se encontro "winget" en este Windows para instalar %~2 automaticamente.
  echo Instala %~2 manualmente y vuelve a darle doble clic a este archivo.
  exit /b 1
)
winget install --id %~1 -e --source winget --accept-package-agreements --accept-source-agreements
if errorlevel 1 (
  echo AVISO: winget devolvio un aviso al instalar %~2. Verificando si ya quedo disponible...
)
exit /b 0

:CheckNodeVersion
where node >nul 2>&1
if errorlevel 1 exit /b 1
powershell -NoProfile -Command "$v = [version]((& node --version).Trim().TrimStart('v')); if ($v -ge [version]'24.21.0') { exit 0 } else { exit 1 }" >nul 2>&1
exit /b %errorlevel%

:RefreshPath
for /f "usebackq delims=" %%P in (`powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"`) do set "PATH=%%P"
exit /b 0

:EndError
echo.
echo Hubo un problema en el paso anterior. Copia el mensaje de arriba y envialo en el chat para ayudarte de inmediato.

:EndPause
echo.
pause
exit /b 0
