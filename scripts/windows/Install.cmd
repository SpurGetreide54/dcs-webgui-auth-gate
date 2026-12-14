@echo off
rem starts the installer window, the window asks for administrator rights itself
start "" powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0install-gui.ps1"
