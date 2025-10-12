#!/bin/bash

# Quick check script for Instantly integration
# Run this on Hostinger VPS to verify everything is working

echo "🔍 Checking Instantly Integration Setup..."
echo ""

# Check PM2 status
echo "📊 PM2 Status:"
pm2 status | grep mcp-brand-analyzer
echo ""

# Check health endpoint
echo "🏥 MCP Health Check:"
curl -s http://localhost:3100/health | jq . || echo "⚠️  jq not installed, showing raw response:"
curl -s http://localhost:3100/health
echo ""
echo ""

# Check if new endpoint is available
echo "🆕 Testing new Instagram endpoint:"
curl -s -X POST http://localhost:3100/api/analyze-instagram \
  -H "Content-Type: application/json" \
  -d '{}' | head -n 5
echo ""
echo ""

# Show recent logs
echo "📝 Recent MCP logs (last 20 lines):"
pm2 logs mcp-brand-analyzer --lines 20 --nostream
echo ""

# Show endpoints
echo "✅ Available endpoints:"
echo "  - POST /api/analyze-brand        (Full analysis)"
echo "  - POST /api/analyze-instagram    (Instagram only) ← NEW!"
echo "  - POST /api/analyze-website      (Website only)"
echo "  - POST /api/analyze-image        (Image quality)"
echo "  - GET  /health                   (Health check)"
echo ""

echo "🎯 Next: Import workflows to n8n at http://72.60.213.239:5678"
