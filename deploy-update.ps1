# Quick update for MCP Brand Analyzer on Hostinger

Write-Host "📤 Uploading updated files to Hostinger..." -ForegroundColor Cyan
Write-Host "   - http-bridge.js (Instagram post URL support)" -ForegroundColor Gray
Write-Host "   - index.js (empli.fi and shortened URL support)" -ForegroundColor Gray
Write-Host ""

$VPS_HOST = "root@72.60.213.239"
$REMOTE_PATH = "~/mcp-brand-analyzer"

# Upload updated files
scp http-bridge.js index.js "${VPS_HOST}:${REMOTE_PATH}/"

if ($LASTEXITCODE -ne 0) {
    Write-Host "❌ Upload failed" -ForegroundColor Red
    exit 1
}

Write-Host "✅ File uploaded" -ForegroundColor Green
Write-Host ""

# Restart the server
Write-Host "🔄 Restarting MCP Brand Analyzer..." -ForegroundColor Yellow

ssh $VPS_HOST "pm2 restart mcp-brand-analyzer"

Write-Host ""
Write-Host "✅ Update complete!" -ForegroundColor Green
Write-Host "🌐 Server: http://72.60.213.239:3100" -ForegroundColor Cyan
