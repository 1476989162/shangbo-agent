@echo off
setlocal
set "ROOT=%~dp0.."
if /I "%~1"=="exec" (
  shift
)
set "PROMPT=%~1"
if exist "%ROOT%\dist\win-unpacked\尚搏 Agent.exe" (
  "%ROOT%\dist\win-unpacked\尚搏 Agent.exe" --exec "%PROMPT%" --cwd "%CD%"
) else (
  call npx --prefix "%ROOT%" electron "%ROOT%\out\main\index.js" --exec "%PROMPT%" --cwd "%CD%"
)
