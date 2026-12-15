@echo off
:: Double-click to start the Claude usage dashboard.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 22.13 or newer is needed: https://nodejs.org & pause & exit /b 1)
if not exist node_modules (echo Installing for the first time... & call npm install --omit=dev || (pause & exit /b 1))
call npm start
pause
