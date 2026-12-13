# KIE AI one-time setup. Run:  powershell -ExecutionPolicy Bypass -File setup.ps1
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
Set-Location $PSScriptRoot

function Get-WithRetry($url, $out) {
    for ($i = 1; $i -le 4; $i++) {
        try { Invoke-WebRequest -Uri $url -OutFile $out -TimeoutSec 600 -UseBasicParsing; return $true }
        catch { Write-Host "   attempt $i failed: $($_.Exception.Message)"; Start-Sleep -Seconds (3 * $i) }
    }
    return $false
}

Write-Host "`n[1/4] Python environment" -ForegroundColor Cyan
if (-not (Test-Path .venv)) { python -m venv .venv }
& .\.venv\Scripts\python.exe -m pip install --disable-pip-version-check -q -r requirements.txt
if ($LASTEXITCODE -ne 0) { Write-Host "   pip failed; check your internet and run setup again." -ForegroundColor Red; exit 1 }

Write-Host "[2/4] Voice ID model (26 MB)" -ForegroundColor Cyan
New-Item -ItemType Directory -Force models, tools | Out-Null
if (-not (Test-Path models\speaker.onnx)) {
    $ok = Get-WithRetry "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_resnet34.onnx" "models\speaker.onnx"
    if (-not $ok) { Write-Host "   Skipped. Voice ID will be off until this downloads (run setup again later)." -ForegroundColor Yellow }
} else { Write-Host "   already there" }

Write-Host "[3/4] Android platform-tools (adb)" -ForegroundColor Cyan
if (-not (Test-Path tools\platform-tools\adb.exe)) {
    if (Get-WithRetry "https://dl.google.com/android/repository/platform-tools-latest-windows.zip" "tools\pt.zip") {
        Expand-Archive tools\pt.zip -DestinationPath tools -Force
        Remove-Item tools\pt.zip
        Write-Host "   installed"
    } else { Write-Host "   Skipped. Phone control needs this: run setup again later." -ForegroundColor Yellow }
} else { Write-Host "   already there" }

Write-Host "[4/4] Config" -ForegroundColor Cyan
if (-not (Test-Path .env)) { Copy-Item .env.example .env; Write-Host "   created .env: paste your free API keys into it (or add them in the app)" }
else { Write-Host "   .env already exists" }

Write-Host "`nDone. Start KIE with:  start.bat" -ForegroundColor Green
