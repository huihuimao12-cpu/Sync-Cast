@echo off
chcp 65001 >nul
cd /d "%~dp0"
title SyncCast
where node >nul 2>nul
if errorlevel 1 goto :no_node
node launch.mjs %*
pause
exit /b %errorlevel%

:no_node
echo.
echo ============================================================
echo   Node.js not found / 未检测到 Node.js 运行环境
echo ============================================================
echo   请先前往官网下载安装 Node.js 20 LTS 或更高版本:
echo   https://nodejs.org/
echo.
echo   安装完成后重新双击 SyncCast.bat 即可直接运行。
echo ============================================================
echo.
pause
exit /b 1
