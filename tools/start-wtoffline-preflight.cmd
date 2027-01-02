@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-wtoffline-preflight.ps1" %*
set "PREFLIGHT_EXIT=%ERRORLEVEL%"
endlocal & exit /b %PREFLIGHT_EXIT%
