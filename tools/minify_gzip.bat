@echo off
chcp 65001 >nul
setlocal

if "%~1"=="" (
    node "%~dp0minify_gzip.mjs"
    echo.
    pause
    exit /b 1
)

if not exist "%~dp0node_modules" (
    echo Installing dependencies...
    pushd "%~dp0"
    call npm install
    if errorlevel 1 (
        popd
        echo npm install failed.
        pause
        exit /b 1
    )
    popd
)

node "%~dp0minify_gzip.mjs" %*
echo.
pause
