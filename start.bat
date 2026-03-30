@echo off
title NetSuite Proto Automation
cd /d "%~dp0"

echo.
echo ================================================
echo   NetSuite Proto Automation
echo ================================================
echo.

:: ── Check Node.js ────────────────────────────────
where node >nul 2>&1
if %errorlevel% neq 0 (
    echo  ERROR: Node.js is not installed.
    echo.
    echo  Please download and install it from:
    echo    https://nodejs.org/
    echo.
    echo  Choose the LTS version. After installing,
    echo  close this window and double-click start.bat again.
    echo.
    pause
    exit /b 1
)

for /f "tokens=*" %%v in ('node -v') do set NODE_VER=%%v
echo  Node.js %NODE_VER% found.
echo.

:: ── Run script (preflight handles npm + Playwright) ──
node automate.js %*

:: ── Keep window open when done ───────────────────
echo.
pause
