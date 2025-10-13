#!/usr/bin/env node

/**
 * HTTP Bridge for Brand Analyzer MCP Server
 *
 * This creates an HTTP API wrapper around the MCP server so it can be called from n8n.
 * n8n doesn't natively support MCP yet, so this bridge allows HTTP requests to MCP tools.
 */

import express from 'express';
import { spawn } from 'child_process';
import axios from 'axios';
import * as cheerio from 'cheerio';
import fs from 'fs';
import path from 'path';

const app = express();
const PORT = process.env.PORT || 3100;

// Simple in-memory cache with file backup
const CACHE_DIR = '/tmp/instagram-cache';
if (!fs.existsSync(CACHE_DIR)) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

// Apify credentials (from environment variables)
const APIFY_API_KEY = process.env.APIFY_API_KEY || '';
const APIFY_INSTAGRAM_SCRAPER_URL = 'https://api.apify.com/v2/acts/apify~instagram-profile-scraper/run-sync-get-dataset-items';

if (!APIFY_API_KEY) {
  console.error('ERROR: APIFY_API_KEY environment variable is not set!');
  console.error('Please set it in your .env file or environment');
}

app.use(express.json());

// Start MCP server as subprocess
const mcpProcess = spawn('node', ['index.js'], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

let requestId = 1;
const pendingRequests = new Map();

// Handle MCP server stdout (responses)
mcpProcess.stdout.on('data', (data) => {
  try {
    const lines = data.toString().split('\n').filter(line => line.trim());

    for (const line of lines) {
      const response = JSON.parse(line);

      if (response.id && pendingRequests.has(response.id)) {
        const { resolve } = pendingRequests.get(response.id);
        pendingRequests.delete(response.id);
        resolve(response);
      }
    }
  } catch (error) {
    console.error('Failed to parse MCP response:', error);
  }
});

// Send request to MCP server
function callMCPTool(toolName, toolArguments) {
  return new Promise((resolve, reject) => {
    const id = requestId++;

    const request = {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: toolArguments,
      },
    };

    pendingRequests.set(id, { resolve, reject });

    mcpProcess.stdin.write(JSON.stringify(request) + '\n');

    // Timeout after 30 seconds
    setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        reject(new Error('MCP request timeout'));
      }
    }, 30000);
  });
}

// Helper: Scrape Instagram profile using Apify
async function scrapeInstagramProfile(username) {
  try {
    console.log(`Scraping Instagram profile: @${username}`);

    const response = await axios.post(
      APIFY_INSTAGRAM_SCRAPER_URL,
      {
        usernames: [username],
        resultsLimit: 1
      },
      {
        headers: {
          'Authorization': `Bearer ${APIFY_API_KEY}`,
          'Content-Type': 'application/json'
        },
        timeout: 60000 // 60 seconds - Apify can take time
      }
    );

    if (!response.data || response.data.length === 0) {
      throw new Error('No data returned from Instagram scraper');
    }

    const profileData = response.data[0];
    console.log(`Successfully scraped @${username}: ${profileData.followersCount} followers`);

    // Extract website from bio links
    let websiteUrl = null;
    if (profileData.externalUrl) {
      websiteUrl = profileData.externalUrl;
    } else if (profileData.externalUrlShimmed) {
      websiteUrl = profileData.externalUrlShimmed;
    }

    // Extract email from Instagram bio
    const bio = profileData.biography || '';
    const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
    const bioEmails = bio.match(emailRegex) || [];
    const bioEmail = bioEmails.length > 0 ? bioEmails[0] : null;

    return {
      username: profileData.username,
      fullName: profileData.fullName,
      bio: bio,
      bioEmail: bioEmail, // Email extracted from bio
      followers: profileData.followersCount || 0,
      following: profileData.followsCount || 0,
      postsCount: profileData.postsCount || 0,
      websiteUrl: websiteUrl,
      verified: profileData.verified || false,
      isPrivate: profileData.private || false,
      profilePicUrl: profileData.profilePicUrl,
    };
  } catch (error) {
    console.error('Apify Instagram scraping error:', error.message);
    throw new Error(`Failed to scrape Instagram: ${error.message}`);
  }
}

// Helper: Extract username from Instagram post URLs using Apify
async function getUsernameFromInstagramPost(postUrl) {
  try {
    console.log(`Extracting username from post URL: ${postUrl}`);

    // Use Apify Post Scraper to get post data
    const response = await axios.post(
      'https://api.apify.com/v2/acts/apify~instagram-post-scraper/run-sync-get-dataset-items',
      {
        directUrls: [postUrl],
        resultsLimit: 1
      },
      {
        headers: {
          'Authorization': `Bearer ${APIFY_API_KEY}`,
          'Content-Type': 'application/json'
        },
        timeout: 60000
      }
    );

    if (!response.data || response.data.length === 0) {
      console.error('No data returned from Apify post scraper');
      return null;
    }

    const postData = response.data[0];
    const username = postData.ownerUsername;

    if (username) {
      console.log(`✓ Extracted username from post: @${username}`);
      return username;
    }

    console.error('No username found in post data');
    return null;
  } catch (error) {
    console.error('Failed to extract username from post using Apify:', error.message);
    return null;
  }
}

// Cache helper functions
function getCachePath(username) {
  return path.join(CACHE_DIR, `${username}.json`);
}

function saveToCache(username, data) {
  try {
    const cachePath = getCachePath(username);
    fs.writeFileSync(cachePath, JSON.stringify(data, null, 2));
    console.log(`✓ Cached analysis for @${username}`);
  } catch (error) {
    console.error(`Failed to cache data for @${username}:`, error.message);
  }
}

function loadFromCache(username) {
  try {
    const cachePath = getCachePath(username);
    if (fs.existsSync(cachePath)) {
      const data = fs.readFileSync(cachePath, 'utf8');
      console.log(`✓ Loaded cached analysis for @${username}`);
      return JSON.parse(data);
    }
  } catch (error) {
    console.error(`Failed to load cache for @${username}:`, error.message);
  }
  return null;
}

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', mcp_server: 'running' });
});

// Analyze brand (main endpoint)
app.post('/api/analyze-brand', async (req, res) => {
  try {
    const { website, instagram, contactName, location } = req.body;

    if (!website || !instagram) {
      return res.status(400).json({ error: 'Missing required fields: website, instagram' });
    }

    const response = await callMCPTool('analyze_brand', {
      website,
      instagram,
      contactName,
      location,
    });

    if (response.error) {
      return res.status(500).json({ error: response.error });
    }

    const result = JSON.parse(response.result.content[0].text);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Analyze website only
app.post('/api/analyze-website', async (req, res) => {
  try {
    const { url } = req.body;

    if (!url) {
      return res.status(400).json({ error: 'Missing required field: url' });
    }

    const response = await callMCPTool('analyze_website', { url });

    if (response.error) {
      return res.status(500).json({ error: response.error });
    }

    const result = JSON.parse(response.result.content[0].text);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Analyze image quality
app.post('/api/analyze-image', async (req, res) => {
  try {
    const { imageUrl } = req.body;

    if (!imageUrl) {
      return res.status(400).json({ error: 'Missing required field: imageUrl' });
    }

    const response = await callMCPTool('analyze_image_quality', { imageUrl });

    if (response.error) {
      return res.status(500).json({ error: response.error });
    }

    const result = JSON.parse(response.result.content[0].text);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Analyze Instagram profile only (discovers website automatically)
app.post('/api/analyze-instagram', async (req, res) => {
  try {
    let { instagramUsername } = req.body;

    if (!instagramUsername) {
      return res.status(400).json({ error: 'Missing required field: instagramUsername' });
    }

    // Handle Instagram share URLs (profile, post, or reel)
    if (instagramUsername.includes('instagram.com/')) {
      // Extract username from URL
      const match = instagramUsername.match(/instagram\.com\/([^\/\?]+)/);

      if (match && match[1]) {
        const extracted = match[1];

        // If it's a post or reel, try to extract the username
        if (['p', 'reel', 'stories'].includes(extracted)) {
          console.log('Detected Instagram post/reel URL, extracting username...');
          const extractedUsername = await getUsernameFromInstagramPost(instagramUsername);

          if (!extractedUsername) {
            return res.status(400).json({
              error: 'Could not extract username from Instagram post. Please share the profile instead of the post, or send the username directly (e.g., @username)'
            });
          }

          console.log(`Extracted username from post: ${extractedUsername}`);
          instagramUsername = extractedUsername;
        } else {
          // It's a profile URL
          instagramUsername = extracted;
        }
      }
    }

    // Clean username (remove @ and any trailing characters)
    const cleanUsername = instagramUsername.replace(/^@/, '').split('?')[0].split('/')[0].trim();

    console.log(`Final username to scrape: ${cleanUsername}`);

    // Step 1: Scrape Instagram profile using Apify
    const instagramData = await scrapeInstagramProfile(cleanUsername);

    if (instagramData.isPrivate) {
      return res.status(400).json({
        error: 'This Instagram account is private. Cannot analyze private accounts.'
      });
    }

    // Step 2: Check if we have a website URL from Instagram bio
    if (!instagramData.websiteUrl) {
      return res.status(400).json({
        error: `No website found in @${cleanUsername}'s Instagram bio. Cannot proceed with analysis without a website.`,
        suggestion: 'Please ensure the Instagram profile has a website link in the bio.'
      });
    }

    // CRITICAL: Validate that the website URL is real (not made up)
    const websiteUrl = instagramData.websiteUrl;

    // Basic URL validation
    if (!websiteUrl.startsWith('http://') && !websiteUrl.startsWith('https://')) {
      return res.status(400).json({
        error: `Invalid website URL found in Instagram bio: ${websiteUrl}`,
        suggestion: 'The Instagram profile has an invalid link. Please check the bio.'
      });
    }

    console.log(`Found website in bio: ${websiteUrl}`);

    // Step 3: Call analyze_brand with real Instagram data
    const response = await callMCPTool('analyze_brand', {
      website: instagramData.websiteUrl,
      instagram: {
        username: instagramData.username,
        followers: instagramData.followers,
        bio: instagramData.bio,
        latestPostCaption: '',
        engagement: 0, // Could calculate from recent posts if needed
        videoPercentage: 0, // Would need to analyze posts
        emojiPercentage: (instagramData.bio.match(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}]/gu) || []).length / Math.max(instagramData.bio.length, 1) * 100
      },
      contactName: instagramData.fullName || '',
      location: ''
    });

    if (response.error) {
      return res.status(500).json({ error: response.error });
    }

    const result = JSON.parse(response.result.content[0].text);

    // Check if MCP returned an error
    if (result.error) {
      return res.status(500).json({
        error: result.error,
        suggestion: 'The brand analysis failed. This might be due to website access issues.'
      });
    }

    // Validate required data structure
    if (!result.brandData || !result.brandData.website) {
      return res.status(500).json({
        error: 'Brand analysis incomplete: website data missing',
        suggestion: `The website ${websiteUrl} might be blocking automated access or returning errors.`
      });
    }

    // Add Instagram profile data to response
    result.instagramProfile = instagramData;
    result.businessName = instagramData.fullName || instagramData.username;

    // Combine email addresses from Instagram bio and website
    const websiteEmails = result.brandData.website.contactEmails || [];
    let allEmailsWithContext = [];

    // Add bio email if exists (no context available)
    if (instagramData.bioEmail) {
      allEmailsWithContext.push({
        email: instagramData.bioEmail,
        context: instagramData.bio || '',
        source: 'instagram_bio'
      });
    }

    // Add website emails (these have context!)
    allEmailsWithContext.push(...websiteEmails);

    // Remove duplicates (keep one with best context)
    const uniqueEmailsMap = {};
    allEmailsWithContext.forEach(item => {
      const email = item.email.toLowerCase();
      if (!uniqueEmailsMap[email] || item.context.length > uniqueEmailsMap[email].context.length) {
        uniqueEmailsMap[email] = item;
      }
    });

    allEmailsWithContext = Object.values(uniqueEmailsMap);

    // INTELLIGENT CONTEXT-BASED EMAIL SCORING
    // Analyzes the text around each email to determine its purpose
    function scoreEmailWithContext(emailData) {
      let score = 0;
      const email = emailData.email;
      const context = (emailData.context || '').toLowerCase();
      const lowerEmail = email.toLowerCase();
      const prefix = lowerEmail.split('@')[0];
      const domain = lowerEmail.split('@')[1];

      // === CONTEXT ANALYSIS (Most Important!) ===
      // Analyze the text around the email to understand its purpose

      // HIGHEST PRIORITY: General inquiries & contact phrases
      const generalContactPhrases = [
        'general inquiries', 'general questions', 'get in touch', 'reach out',
        'talk to us', 'speak with us', 'contact us', 'questions or comments',
        'for all inquiries', 'any questions', 'business inquiries'
      ];
      if (generalContactPhrases.some(phrase => context.includes(phrase))) {
        score += 100;
        console.log(`  [${email}] +100: General contact phrases`);
      }

      // HIGH PRIORITY: Collaboration & partnership terms
      const collaborationPhrases = [
        'collaboration', 'partner', 'work with', 'work together',
        'opportunities', 'projects', 'interested in'
      ];
      if (collaborationPhrases.some(phrase => context.includes(phrase))) {
        score += 80;
        console.log(`  [${email}] +80: Collaboration/partnership`);
      }

      // MEDIUM-HIGH: Customer service (decent fallback)
      const customerServicePhrases = [
        'customer service', 'customer care', 'help with', 'assistance'
      ];
      if (customerServicePhrases.some(phrase => context.includes(phrase))) {
        score += 50;
        console.log(`  [${email}] +50: Customer service`);
      }

      // LOW PRIORITY: Press/media
      const pressPhrases = [
        'press', 'media inquiries', 'journalist', 'press release', 'pr '
      ];
      if (pressPhrases.some(phrase => context.includes(phrase))) {
        score += 15;
        console.log(`  [${email}] +15: Press/media`);
      }

      // AVOID: Wrong departments
      const avoidPhrases = [
        'returns', 'refund', 'shipping', 'delivery', 'tracking',
        'careers', 'jobs', 'employment', 'hr ', 'legal', 'privacy policy'
      ];
      if (avoidPhrases.some(phrase => context.includes(phrase))) {
        score -= 60;
        console.log(`  [${email}] -60: Wrong department`);
      }

      // === EMAIL PREFIX ANALYSIS (Secondary) ===
      // These are backup signals when context is limited

      // Friendly prefixes
      if (['hello', 'hi', 'hey', 'talk', 'chat'].some(word => prefix.includes(word))) {
        score += 40;
      }

      // Generic contact prefixes
      if (['contact', 'info', 'inquiry', 'inquiries'].some(word => prefix === word)) {
        score += 30;
      }

      // Avoid automated emails
      if (prefix.includes('noreply') || prefix.includes('no-reply')) {
        score -= 1000;
      }

      // Avoid clearly wrong departments
      if (['returns', 'shipping', 'billing', 'legal', 'hr'].some(word => prefix === word)) {
        score -= 50;
      }

      // === DOMAIN ANALYSIS ===
      // Business domain bonus
      const genericDomains = ['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'protonmail.com', 'icloud.com'];
      if (!genericDomains.includes(domain)) {
        score += 50;
      }

      // Filter out service providers
      if (['wix', 'shopify', 'klaviyo', 'sentry'].some(word => lowerEmail.includes(word))) {
        score -= 500;
      }

      // === LENGTH BONUS ===
      if (email.length < 30) score += 10;

      return score;
    }

    // Score all emails and pick the best one
    console.log(`\n=== SCORING ${allEmailsWithContext.length} EMAILS ===`);
    let bestEmailData = null;
    let bestScore = -Infinity;

    const scoredEmails = [];
    for (const emailData of allEmailsWithContext) {
      console.log(`\nScoring: ${emailData.email}`);
      console.log(`Context: "${emailData.context.substring(0, 100)}..."`);

      const score = scoreEmailWithContext(emailData);
      scoredEmails.push({
        email: emailData.email,
        score: score,
        context: emailData.context.substring(0, 200)
      });

      if (score > bestScore) {
        bestScore = score;
        bestEmailData = emailData;
      }

      console.log(`Total score: ${score}\n`);
    }

    // Sort by score for display
    scoredEmails.sort((a, b) => b.score - a.score);

    result.contactEmail = bestEmailData ? bestEmailData.email : null;
    result.allEmails = allEmailsWithContext.map(e => e.email); // For display
    result.emailScores = scoredEmails; // Full scoring details for debugging

    console.log(`\n=== FINAL SELECTION ===`);
    console.log(`Best email: ${result.contactEmail} (score: ${bestScore})`);
    scoredEmails.forEach((e, i) => {
      const badge = i === 0 ? '⭐' : '  ';
      console.log(`${badge} ${e.score}: ${e.email}`);
    });

    // Save to cache for later retrieval (avoid re-scraping)
    saveToCache(cleanUsername, result);

    res.json(result);
  } catch (error) {
    console.error('Instagram analysis error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get cached analysis (no Apify call!)
app.get('/api/get-cached/:username', (req, res) => {
  try {
    const username = req.params.username.replace(/^@/, '').trim();
    const cached = loadFromCache(username);

    if (cached) {
      res.json(cached);
    } else {
      res.status(404).json({
        error: `No cached data found for @${username}`,
        suggestion: 'Please analyze this profile first using /api/analyze-instagram'
      });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Clear cache for specific username
app.delete('/api/clear-cache/:username', (req, res) => {
  try {
    const username = req.params.username.replace(/^@/, '').trim();
    const cachePath = getCachePath(username);

    if (fs.existsSync(cachePath)) {
      fs.unlinkSync(cachePath);
      console.log(`✓ Cleared cache for @${username}`);
      res.json({ success: true, message: `Cache cleared for @${username}` });
    } else {
      res.json({ success: true, message: `No cache found for @${username} (nothing to clear)` });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Cache data endpoint (for Workflow 1 to store data)
app.post('/api/cache-data', (req, res) => {
  try {
    const data = req.body;
    const username = data.instagramUsername;

    if (!username) {
      return res.status(400).json({ error: 'Missing instagramUsername in data' });
    }

    saveToCache(username, data);
    res.json({ success: true, message: `Data cached for @${username}`, data: data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get latest cache (for Workflow 3 edit handler)
app.get('/api/get-latest-cache', (req, res) => {
  try {
    // Get all cache files and find the most recent one
    const files = fs.readdirSync(CACHE_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => ({
        name: f,
        path: path.join(CACHE_DIR, f),
        mtime: fs.statSync(path.join(CACHE_DIR, f)).mtime
      }))
      .sort((a, b) => b.mtime - a.mtime);

    if (files.length === 0) {
      return res.status(404).json({ error: 'No cache files found' });
    }

    // Read the most recent cache file
    const latestFile = files[0];
    const data = fs.readFileSync(latestFile.path, 'utf8');
    const cached = JSON.parse(data);

    console.log(`✓ Loaded latest cache: ${latestFile.name}`);
    res.json(cached);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Handle MCP server errors
mcpProcess.stderr.on('data', (data) => {
  const message = data.toString();
  if (!message.includes('running on stdio')) {
    console.error('MCP Server Error:', message);
  }
});

mcpProcess.on('close', (code) => {
  console.error(`MCP server exited with code ${code}`);
  process.exit(code);
});

// Start HTTP server
app.listen(PORT, () => {
  console.log(`HTTP Bridge running on http://localhost:${PORT}`);
  console.log('Endpoints:');
  console.log('  POST   /api/analyze-brand');
  console.log('  POST   /api/analyze-website');
  console.log('  POST   /api/analyze-image');
  console.log('  POST   /api/analyze-instagram (auto-caches)');
  console.log('  GET    /api/get-cached/:username (retrieves cache)');
  console.log('  DELETE /api/clear-cache/:username (clears cache)');
  console.log('  GET    /health');
});
