@echo off
rem ---------------------------------------------------------------------------
rem  Stops the app, the llama.cpp model servers and the Postgres container.
rem  Database data is kept (the Docker volume is not removed).
rem ---------------------------------------------------------------------------
cd /d "%~dp0"

echo Stopping app...
taskkill /FI "WINDOWTITLE eq RAG app*" /T /F >nul 2>&1

echo Stopping model servers...
taskkill /FI "WINDOWTITLE eq RAG models*" /T /F >nul 2>&1
rem Catch any llama-server left behind by a closed window.
taskkill /IM llama-server.exe /F >nul 2>&1

echo Stopping Postgres...
docker info >nul 2>&1
if errorlevel 1 (
  echo   Docker is not running - nothing to stop.
) else (
  docker compose stop db
)

echo.
echo All services stopped. Docker Desktop itself is left running; quit it from the tray if you like.
timeout /t 5 >nul
