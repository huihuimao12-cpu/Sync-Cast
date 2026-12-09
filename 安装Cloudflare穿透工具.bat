@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Install Cloudflare Tunnel

echo 正在尝试通过 winget 安装 Cloudflare.cloudflared ...
winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements
if errorlevel 1 goto :fallback_dl
echo.
echo 安装成功！请重启 SyncCast.bat 并在公网穿透下拉框选择 Cloudflare Tunnel。
pause
exit /b 0

:fallback_dl
echo.
echo winget 安装未成功，正在尝试直接下载 cloudflared.exe 到 bin\cloudflared.exe ...
if not exist "%~dp0bin" mkdir "%~dp0bin"
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::Tls12; Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile '%~dp0bin\cloudflared.exe'"
if exist "%~dp0bin\cloudflared.exe" goto :dl_ok
echo.
echo 下载失败，请检查网络连接（可开启代理后重试），或改用其他隧道/组网方式。
pause
exit /b 1

:dl_ok
echo.
echo 下载成功！已保存到 bin\cloudflared.exe，请重启 SyncCast.bat 即可使用。
pause
exit /b 0
