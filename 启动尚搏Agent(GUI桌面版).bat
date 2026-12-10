@echo off
chcp 65001 >nul
title Launch Shangbo Agent GUI (Dev)

rem Always launch dev mode from source so the latest code is used.
cd /d "%~dp0"
echo [INFO] Starting dev server from source...
call npm run dev
