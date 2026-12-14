@echo off
setlocal
cd /d "%~dp0"

if not exist "config.json" (
    if "%~1"=="" (
        echo [Tip] config.json not found. You can copy config.example.json to config.json first.
    )
)

node src/cli.mjs run %*
exit /b %errorlevel%
