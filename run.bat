@echo off
cd /d "%~dp0"
rem libraries are missing or outdated: install what package.json asks for
call npm ls >nul 2>nul
if errorlevel 1 call npm install --no-fund
call npm start
