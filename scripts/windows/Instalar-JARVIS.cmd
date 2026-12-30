@echo off
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/jrochoam-debug/nod/jarvis/scripts/windows/bootstrap.ps1 -OutFile $env:TEMP\bootstrap-jarvis.ps1; & $env:TEMP\bootstrap-jarvis.ps1"
