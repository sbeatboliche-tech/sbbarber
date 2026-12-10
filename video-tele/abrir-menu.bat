@echo off
REM Abre el menu para armar el video de Instagram del pendrive (http://localhost:3940)
cd /d "%~dp0"
start "" cmd /c "timeout /t 2 >nul & start http://localhost:3940"
node servidor.mjs
pause
