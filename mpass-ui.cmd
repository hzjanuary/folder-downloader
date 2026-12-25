@echo off
chcp 65001 >nul
title Folder Downloader — OneDrive UI
echo Dang khoi dong giao dien Folder Downloader...
node "%~dp0ui-server.mjs" %*
if errorlevel 1 (
  echo.
  echo Khong chay duoc Node.js. Vui long kiem tra Node.js 18+ da duoc cai dat.
  pause
)
