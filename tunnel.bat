@echo off
rem Gives your KIE server a free public HTTPS address (Cloudflare quick tunnel).
rem Start start.bat first, then run this in a second window.
cd /d "%~dp0"
if not exist tools\cloudflared.exe (
  echo Downloading cloudflared...
  powershell -NoProfile -Command "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile 'tools\cloudflared.exe'"
)
echo.
echo  Look below for a line like  https://something.trycloudflare.com
echo  Open it as:  https://something.trycloudflare.com/#token=YOUR_TOKEN
echo  Or in your Cloudflare Pages site, enter it as the Server address.
echo  Anyone with the link AND your token can use KIE. Close this window to go offline.
echo.
tools\cloudflared.exe tunnel --url https://localhost:8443 --no-tls-verify
pause
