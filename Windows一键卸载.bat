@echo off
setlocal
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\uninstall-windows.ps1" -PauseOnExit %* & call exit /b %%ERRORLEVEL%%
