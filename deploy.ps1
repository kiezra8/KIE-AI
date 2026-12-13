# Build KIE AI and publish it to Cloudflare Pages (free), with the chat backend in functions/.
# Run with:  deploy.bat   (first time it opens your browser to log in to Cloudflare)
$ErrorActionPreference = 'Continue'
Set-Location $PSScriptRoot
$project = if ($args.Count -gt 0) { $args[0] } else { 'kie-ai' }

function Invoke-Wrangler { & npx --yes wrangler@4 @args }

Write-Host "`n[1/4] Cloudflare login" -ForegroundColor Cyan
Invoke-Wrangler whoami 2>&1 | Out-String | Tee-Object -Variable who | Out-Null
if ($who -match 'not authenticated|You are not logged in') {
    Write-Host "   A browser window will open: click 'Allow'."
    Invoke-Wrangler login
}

Write-Host "[2/4] Project '$project'" -ForegroundColor Cyan
$list = Invoke-Wrangler pages project list 2>&1 | Out-String
if ($list -notmatch "\b$project\b") {
    Invoke-Wrangler pages project create $project --production-branch main
} else { Write-Host "   already exists" }

Write-Host "[3/4] Secrets (API keys from .env, stored encrypted at Cloudflare)" -ForegroundColor Cyan
$envFile = Get-Content .env -ErrorAction SilentlyContinue
$secrets = @{}
foreach ($name in 'GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY', 'MISTRAL_API_KEY', 'CLOUD_ACCESS_CODE') {
    $line = $envFile | Where-Object { $_ -match "^$name=(.+)$" } | Select-Object -First 1
    if ($line) {
        $target = if ($name -eq 'CLOUD_ACCESS_CODE') { 'ACCESS_CODE' } else { $name }
        $secrets[$target] = ($line -split '=', 2)[1].Trim()
    }
}
if ($secrets.Count) {
    $tmp = Join-Path $env:TEMP ("kie-secrets-" + [guid]::NewGuid() + ".json")
    [IO.File]::WriteAllText($tmp, ($secrets | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding $false))
    try { Invoke-Wrangler pages secret bulk $tmp --project-name $project } finally { Remove-Item $tmp -Force }
    Write-Host "   set: $($secrets.Keys -join ', ')"
} else { Write-Host "   no keys in .env: add GROQ_API_KEY or GEMINI_API_KEY to .env and run again" -ForegroundColor Yellow }

Write-Host "[4/4] Building and uploading the app" -ForegroundColor Cyan
& npm install --no-audit --no-fund
& npm run build
if ($LASTEXITCODE -ne 0) { Write-Host "Build failed (see above)." -ForegroundColor Red; exit 1 }
Invoke-Wrangler pages deploy dist --project-name $project --branch main --commit-dirty=true

Write-Host "`nDone. Your app: https://$project.pages.dev  (the exact address is printed above)" -ForegroundColor Green
Write-Host "On your phone: open it in Chrome, then menu > Add to Home screen / Install app." -ForegroundColor Green
