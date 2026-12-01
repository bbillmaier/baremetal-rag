@echo off
setlocal EnableDelayedExpansion
rem ---------------------------------------------------------------------------
rem  Starts the whole stack: Postgres (Docker), the llama.cpp model servers,
rem  indexes any new/changed documents, then the web app.
rem  Model servers and the app each run in their own window. Use stop.bat to stop.
rem ---------------------------------------------------------------------------
cd /d "%~dp0"
title Maintenance Assistant - starting

if not exist node_modules (
  echo [setup] Installing npm packages...
  call npm install || goto :fail
)
if not exist .env copy .env.example .env >nul

rem ---- 1. Docker + Postgres ---------------------------------------------------
docker info >nul 2>&1
if not errorlevel 1 goto docker_ready
echo [1/5] Starting Docker Desktop...
start "" "C:\Program Files\Docker\Docker\Docker Desktop.exe"
set /a tries=0
:wait_docker
timeout /t 3 /nobreak >nul
docker info >nul 2>&1
if not errorlevel 1 goto docker_ready
set /a tries+=1
if !tries! geq 60 ( echo Docker did not start within 3 minutes. & goto :fail )
goto wait_docker
:docker_ready
echo [1/5] Starting Postgres...
docker compose up -d db || goto :fail
set /a tries=0
:wait_db
docker compose exec -T db pg_isready -U rag >nul 2>&1
if not errorlevel 1 goto db_ready
set /a tries+=1
if !tries! geq 30 ( echo Postgres did not become ready. & goto :fail )
timeout /t 2 /nobreak >nul
goto wait_db
:db_ready

rem ---- 2. Model servers -------------------------------------------------------
echo [2/5] Starting model servers (window "RAG models")...
start "RAG models" /min cmd /k "npm run models"
call :wait_url http://127.0.0.1:8082/health "embedding server" || goto :fail
call :wait_url http://127.0.0.1:8083/health "reranker" || goto :fail
call :wait_url http://127.0.0.1:8081/health "chat model" || goto :fail

rem ---- 3. Index new or changed documents (unchanged files are skipped) --------
echo [3/5] Indexing new or changed documents in data\docs...
call npm run ingest --silent
if errorlevel 1 echo       Some documents failed to ingest - see messages above. Continuing.

rem ---- 4. Web UI build (only if missing) --------------------------------------
if not exist web\dist\index.html (
  echo [4/5] Building web UI...
  call npm run build:web --silent || goto :fail
) else (
  echo [4/5] Web UI already built.
)

rem ---- 5. App server ----------------------------------------------------------
echo [5/5] Starting app (window "RAG app")...
start "RAG app" /min cmd /k "npm start"
call :wait_url http://localhost:3000/api/health "app" || goto :fail

echo.
echo  Ready: http://localhost:3000
echo  Run stop.bat to shut everything down.
start "" http://localhost:3000
timeout /t 5 >nul
exit /b 0

rem ---- helpers ----------------------------------------------------------------
:wait_url
set /a n=0
:wait_url_loop
curl.exe -s -f -o nul %1 >nul 2>&1
if not errorlevel 1 ( echo       %~2 is up. & exit /b 0 )
set /a n+=1
if !n! geq 90 ( echo       %~2 did not respond at %1 after 3 minutes. Check its window. & exit /b 1 )
timeout /t 2 /nobreak >nul
goto wait_url_loop

:fail
echo.
echo  Startup failed. Fix the error above, then run stop.bat and start.bat again.
pause
exit /b 1
