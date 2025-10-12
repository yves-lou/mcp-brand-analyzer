#!/bin/bash

# MCP Brand Analyzer - Hostinger VPS Deployment Script
# Run this script on your Hostinger server after uploading the files

set -e

echo "🚀 Starting MCP Brand Analyzer deployment..."

# Check if Node.js is installed
if ! command -v node &> /dev/null; then
    echo "❌ Node.js is not installed. Installing..."
    curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -
    sudo apt-get install -y nodejs
fi

echo "✅ Node.js version: $(node -v)"
echo "✅ npm version: $(npm -v)"

# Install dependencies
echo "📦 Installing dependencies..."
npm install --production

# Check if PM2 is installed
if ! command -v pm2 &> /dev/null; then
    echo "📦 Installing PM2 process manager..."
    npm install -g pm2
fi

# Stop existing MCP server if running
pm2 stop mcp-brand-analyzer 2>/dev/null || true
pm2 delete mcp-brand-analyzer 2>/dev/null || true

# Start MCP server with PM2
echo "🔄 Starting MCP server with PM2..."
pm2 start http-bridge.js --name mcp-brand-analyzer \
    --max-memory-restart 512M \
    --time

# Save PM2 configuration
pm2 save

# Setup PM2 to start on reboot
pm2 startup || true

echo ""
echo "✅ MCP Brand Analyzer deployed successfully!"
echo ""
echo "Server is running on: http://localhost:3100"
echo ""
echo "📊 Useful commands:"
echo "  - Check status:  pm2 status"
echo "  - View logs:     pm2 logs mcp-brand-analyzer"
echo "  - Restart:       pm2 restart mcp-brand-analyzer"
echo "  - Stop:          pm2 stop mcp-brand-analyzer"
echo ""
echo "🧪 Test the server:"
echo "  curl http://localhost:3100/health"
echo ""
