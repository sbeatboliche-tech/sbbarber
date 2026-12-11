@echo off
REM Abre el menu para armar el video de Instagram del pendrive (http://localhost:3940/edicion)
REM Usa Chrome si esta instalado; si no, el navegador por defecto.
cd /d "%~dp0"
set "NAV="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "NAV=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined NAV if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "NAV=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined NAV if exist "%LocalAppData%\Google\Chrome\Application\chrome.exe" set "NAV=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if defined NAV (
  start "" cmd /c "timeout /t 2 >nul & start "" "%NAV%" http://localhost:3940/edicion"
) else (
  start "" cmd /c "timeout /t 2 >nul & start http://localhost:3940/edicion"
)
node servidor.mjs
pause
