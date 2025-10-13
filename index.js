#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import axios from 'axios';
import * as cheerio from 'cheerio';
import sharp from 'sharp';

// Initialize MCP server
const server = new Server(
  {
    name: 'brand-analyzer',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Helper: Fetch website content
async function fetchWebsite(url) {
  try {
    const response = await axios.get(url, {
      timeout: 10000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    return response.data;
  } catch (error) {
    throw new Error(`Failed to fetch website: ${error.message}`);
  }
}

// Helper: Detect and resolve link aggregator pages (linktr.ee, beacons.ai, etc.)
async function resolveLinkAggregator(url) {
  const linkAggregators = ['linktr.ee', 'beacons.ai', 'linkin.bio', 'hoo.be', 'tap.bio', 'solo.to', 'empli.fi', 'link.me', 'bit.ly', 'tinyurl.com', 'shorby.com', 'campsite.bio'];

  const isAggregator = linkAggregators.some(domain => url.includes(domain));

  if (!isAggregator) {
    return { isAggregator: false, actualWebsite: url };
  }

  try {
    const html = await fetchWebsite(url);
    const $ = cheerio.load(html);

    // Look for external website links (not social media)
    const socialDomains = ['instagram.com', 'facebook.com', 'twitter.com', 'tiktok.com', 'youtube.com', 'linkedin.com'];
    let actualWebsite = null;

    $('a[href]').each((_, el) => {
      const href = $(el).attr('href');
      if (href && href.startsWith('http')) {
        const isSocial = socialDomains.some(domain => href.includes(domain));
        if (!isSocial && !linkAggregators.some(domain => href.includes(domain))) {
          actualWebsite = href;
          return false; // Break loop
        }
      }
    });

    return {
      isAggregator: true,
      actualWebsite: actualWebsite || url,
      foundWebsite: !!actualWebsite
    };
  } catch (error) {
    return { isAggregator: true, actualWebsite: url, error: error.message };
  }
}

// Helper: Discover Instagram username from website
function discoverInstagramUsername(html, $) {
  // Method 1: Look for Instagram links in <a> tags
  const instagramLinks = [];
  $('a[href*="instagram.com"]').each((_, el) => {
    const href = $(el).attr('href');
    if (href) instagramLinks.push(href);
  });

  // Method 2: Search in text for instagram.com URLs
  const textMatches = html.match(/instagram\.com\/([a-zA-Z0-9._]+)/gi) || [];
  instagramLinks.push(...textMatches);

  // Extract username from URLs
  for (const link of instagramLinks) {
    const match = link.match(/instagram\.com\/([a-zA-Z0-9._]+)/i);
    if (match && match[1]) {
      const username = match[1].replace(/\/$/, ''); // Remove trailing slash
      // Filter out common non-username paths
      if (!['p', 'reel', 'stories', 'explore', 'accounts', 'direct'].includes(username.toLowerCase())) {
        return username;
      }
    }
  }

  return null; // No Instagram found
}

// Helper: Extract emails from a specific page WITH CONTEXT
async function extractEmailsFromPage(pageUrl) {
  try {
    const html = await fetchWebsite(pageUrl);
    const $ = cheerio.load(html);

    // Remove script and style tags to get clean text
    $('script, style').remove();

    const emailsWithContext = [];
    const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

    // Method 1: Find emails in text content with surrounding context
    $('body *').each((_, element) => {
      const text = $(element).text();
      const emails = text.match(emailRegex);

      if (emails) {
        emails.forEach(email => {
          // Get surrounding text (200 chars before and after email)
          const emailIndex = text.indexOf(email);
          const start = Math.max(0, emailIndex - 200);
          const end = Math.min(text.length, emailIndex + email.length + 200);
          const context = text.substring(start, end).replace(/\s+/g, ' ').trim();

          emailsWithContext.push({
            email: email,
            context: context,
            source: 'text'
          });
        });
      }
    });

    // Method 2: Find emails in mailto links with link text
    $('a[href^="mailto:"]').each((_, element) => {
      const href = $(element).attr('href');
      const linkText = $(element).text().trim();
      const parentText = $(element).parent().text().replace(/\s+/g, ' ').trim();

      const emailMatch = href.match(emailRegex);
      if (emailMatch) {
        emailsWithContext.push({
          email: emailMatch[0],
          context: `${linkText} ${parentText}`.substring(0, 400),
          source: 'mailto'
        });
      }
    });

    // Remove duplicates (same email might appear multiple times)
    const uniqueEmails = {};
    emailsWithContext.forEach(item => {
      if (!uniqueEmails[item.email] || item.context.length > uniqueEmails[item.email].context.length) {
        uniqueEmails[item.email] = item;
      }
    });

    return Object.values(uniqueEmails);
  } catch (error) {
    console.error(`Failed to fetch ${pageUrl}:`, error.message);
    return [];
  }
}

// Helper: Analyze website content and extract brand info
async function analyzeWebsite(url) {
  // Check if URL is a link aggregator and resolve to actual website
  const linkResolution = await resolveLinkAggregator(url);
  const actualUrl = linkResolution.actualWebsite;

  const html = await fetchWebsite(actualUrl);
  const $ = cheerio.load(html);

  // Discover Instagram username
  const instagramUsername = discoverInstagramUsername(html, $);

  // Extract text content
  const bodyText = $('body').text().replace(/\s+/g, ' ').trim();
  const headings = $('h1, h2, h3').map((_, el) => $(el).text()).get().join(' | ');

  // Extract emails WITH CONTEXT from main page
  const mainPageEmails = await extractEmailsFromPage(actualUrl);

  // IMPORTANT: Also check common contact pages for more emails
  const baseUrl = new URL(actualUrl);
  const contactPages = [
    `${baseUrl.origin}/pages/contact`,
    `${baseUrl.origin}/contact`,
    `${baseUrl.origin}/contact-us`,
    `${baseUrl.origin}/pages/contact-us`,
    `${baseUrl.origin}/about`,
    `${baseUrl.origin}/pages/about`
  ];

  // Try to fetch emails from contact pages
  let allEmailsWithContext = [...mainPageEmails];
  for (const contactPage of contactPages) {
    const pageEmails = await extractEmailsFromPage(contactPage);
    allEmailsWithContext = [...allEmailsWithContext, ...pageEmails];
  }

  // Remove duplicates (keep the one with most context)
  const uniqueEmailsMap = {};
  allEmailsWithContext.forEach(item => {
    const email = item.email.toLowerCase();
    if (!uniqueEmailsMap[email] || item.context.length > uniqueEmailsMap[email].context.length) {
      uniqueEmailsMap[email] = item;
    }
  });

  // Filter out invalid and generic emails
  const invalidPatterns = [
    'noreply@', 'no-reply@', 'donotreply@',
    'info@example', 'support@example', 'contact@example',
    'privacy@', 'legal@', 'unsubscribe@',
    'notifications@', 'bounce@', 'postmaster@',
    '@sentry.', '@wixpress.', '@shopify.', '@klaviyo.',
    'wixshoutout', 'example.com', 'test@', 'demo@'
  ];

  const contactEmails = Object.values(uniqueEmailsMap).filter(item => {
    const lowerEmail = item.email.toLowerCase();
    // Must be a valid-looking email
    if (!lowerEmail.includes('@') || !lowerEmail.includes('.')) return false;
    // Filter out invalid patterns
    return !invalidPatterns.some(pattern => lowerEmail.includes(pattern));
  });

  // Find product images
  const productImages = [];
  $('img').each((_, el) => {
    const src = $(el).attr('src');
    const alt = $(el).attr('alt') || '';
    if (src && (alt.toLowerCase().includes('product') ||
                alt.toLowerCase().includes('shop') ||
                src.includes('/products/') ||
                src.includes('/shop/'))) {
      productImages.push({
        url: src.startsWith('http') ? src : new URL(src, actualUrl).href,
        alt,
      });
    }
  });

  // Extract brand voice indicators
  const aboutText = $('section:contains("About"), .about, #about').text().slice(0, 500);
  const hasPricing = bodyText.toLowerCase().includes('$') || bodyText.toLowerCase().includes('€');
  const isEcommerce = $('button:contains("Add to Cart"), button:contains("Buy"), .product').length > 0;

  // Detect tone
  const emojiCount = (bodyText.match(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}]/gu) || []).length;
  const exclamationCount = (bodyText.match(/!/g) || []).length;
  const isCasual = emojiCount > 5 || exclamationCount > 10;
  const isFormal = bodyText.includes('established') || bodyText.includes('heritage') || bodyText.includes('craftsmanship');

  return {
    url: actualUrl, // Return the actual website URL (resolved from linktr.ee if needed)
    originalUrl: url, // Keep original URL for reference
    instagramUsername, // Discovered Instagram username
    contactEmails: contactEmails, // Email addresses WITH CONTEXT for intelligent selection
    headings: headings.slice(0, 300),
    aboutText: aboutText.slice(0, 300),
    bodyExcerpt: bodyText.slice(0, 500),
    productImageCount: productImages.length,
    productImages: productImages.slice(0, 5), // Top 5 product images
    hasEcommerce: isEcommerce,
    hasPricing,
    toneIndicators: {
      casual: isCasual,
      formal: isFormal,
      emojiCount,
      exclamationCount,
    },
  };
}

// Helper: Analyze image quality
async function analyzeImageQuality(imageUrl) {
  try {
    const response = await axios.get(imageUrl, {
      responseType: 'arraybuffer',
      timeout: 10000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });

    const image = sharp(response.data);
    const metadata = await image.metadata();
    const stats = await image.stats();

    // Calculate quality scores
    const resolution = metadata.width * metadata.height;
    const isHighRes = resolution > 500000; // > 500K pixels
    const aspectRatio = metadata.width / metadata.height;

    // Analyze color distribution (professional photos tend to have balanced color)
    const avgBrightness = (stats.channels[0].mean + stats.channels[1].mean + stats.channels[2].mean) / 3;
    const isWellLit = avgBrightness > 100 && avgBrightness < 200;

    return {
      width: metadata.width,
      height: metadata.height,
      resolution,
      format: metadata.format,
      isHighRes,
      aspectRatio: Math.round(aspectRatio * 100) / 100,
      avgBrightness: Math.round(avgBrightness),
      isWellLit,
      qualityScore: (isHighRes ? 40 : 20) + (isWellLit ? 40 : 20) + (aspectRatio > 0.8 && aspectRatio < 1.5 ? 20 : 10),
    };
  } catch (error) {
    return {
      error: `Could not analyze image: ${error.message}`,
      qualityScore: 0,
    };
  }
}

// Tool: Deep Brand Analysis
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'analyze_brand',
        description: 'Performs deep analysis of a brand\'s website, Instagram data, and visual content to recommend services and generate personalized email outreach',
        inputSchema: {
          type: 'object',
          properties: {
            website: {
              type: 'string',
              description: 'Brand website URL',
            },
            instagram: {
              type: 'object',
              description: 'Instagram profile data',
              properties: {
                username: { type: 'string' },
                followers: { type: 'number' },
                bio: { type: 'string' },
                latestPostCaption: { type: 'string' },
                engagement: { type: 'number' },
                videoPercentage: { type: 'number' },
                emojiPercentage: { type: 'number' },
              },
            },
            contactName: {
              type: 'string',
              description: 'Contact person name (if available)',
            },
            location: {
              type: 'string',
              description: 'City/country of the business',
            },
          },
          required: ['website', 'instagram'],
        },
      },
      {
        name: 'analyze_website',
        description: 'Analyzes a website to extract brand information, product images, and tone',
        inputSchema: {
          type: 'object',
          properties: {
            url: {
              type: 'string',
              description: 'Website URL to analyze',
            },
          },
          required: ['url'],
        },
      },
      {
        name: 'analyze_image_quality',
        description: 'Analyzes product image quality (resolution, lighting, composition)',
        inputSchema: {
          type: 'object',
          properties: {
            imageUrl: {
              type: 'string',
              description: 'URL of the image to analyze',
            },
          },
          required: ['imageUrl'],
        },
      },
    ],
  };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    if (name === 'analyze_website') {
      const analysis = await analyzeWebsite(args.url);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(analysis, null, 2),
          },
        ],
      };
    }

    if (name === 'analyze_image_quality') {
      const analysis = await analyzeImageQuality(args.imageUrl);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(analysis, null, 2),
          },
        ],
      };
    }

    if (name === 'analyze_brand') {
      // Step 1: Analyze website
      const websiteAnalysis = await analyzeWebsite(args.website);

      // Step 2: Analyze top 3 product images
      const imageAnalyses = [];
      for (const img of websiteAnalysis.productImages.slice(0, 3)) {
        try {
          const imgAnalysis = await analyzeImageQuality(img.url);
          imageAnalyses.push(imgAnalysis);
        } catch (e) {
          // Skip failed images
        }
      }

      const avgImageQuality = imageAnalyses.length > 0
        ? imageAnalyses.reduce((sum, img) => sum + (img.qualityScore || 0), 0) / imageAnalyses.length
        : 0;

      // Step 3: Combine with Instagram data
      // Use discovered Instagram username if not provided
      const instagram = args.instagram || {};
      if (websiteAnalysis.instagramUsername && !instagram.username) {
        instagram.username = websiteAnalysis.instagramUsername;
      }

      const brandData = {
        website: websiteAnalysis,
        instagram,
        imageQuality: {
          average: Math.round(avgImageQuality),
          samples: imageAnalyses,
        },
      };

      // Step 4: Intelligent service recommendation
      let recommendedService = '';
      let reasoning = '';
      let emailHook = '';
      let confidence = 'medium';

      // Service logic
      if (avgImageQuality >= 60 && instagram.videoPercentage <= 30 && websiteAnalysis.hasEcommerce) {
        recommendedService = 'Subtle AI Motion (Cinemagraphs)';
        reasoning = 'High-quality product photography with low video usage suggests they could benefit from subtle animations to make static images more engaging.';
        emailHook = `I noticed your product photography on ${new URL(args.website).hostname} is really clean`;
        confidence = 'high';
      } else if (instagram.emojiPercentage >= 15 || websiteAnalysis.toneIndicators.casual) {
        recommendedService = 'Creative AI Imagery';
        reasoning = 'Playful brand voice and emoji usage indicates openness to experimental AI-generated visuals.';
        emailHook = `Your Instagram has a really fun, creative vibe (@${instagram.username})`;
        confidence = 'high';
      } else if (instagram.videoPercentage >= 40 && instagram.followers > 5000) {
        recommendedService = 'Full Production/Video Services';
        reasoning = 'High video usage and established following suggest budget for premium video production.';
        emailHook = `I see you're already investing in video content on Instagram`;
        confidence = 'high';
      } else if (avgImageQuality < 40 && websiteAnalysis.hasEcommerce) {
        recommendedService = 'Photography Consultation';
        reasoning = 'Lower image quality suggests opportunity for professional photography guidance.';
        emailHook = `I checked out ${new URL(args.website).hostname} and think there's potential to elevate your product visuals`;
        confidence = 'medium';
      } else {
        recommendedService = 'E-commerce Hover Animations';
        reasoning = 'E-commerce site with moderate image quality could benefit from interactive product animations.';
        emailHook = `Saw your products on ${new URL(args.website).hostname}`;
        confidence = 'medium';
      }

      // Step 5: Generate natural email (template-based, not AI-generated in MCP)
      const emailTemplate = generateEmailTemplate(
        recommendedService,
        emailHook,
        instagram.username,
        args.contactName,
        args.location,
        websiteAnalysis
      );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              brandData,
              recommendation: {
                service: recommendedService,
                reasoning,
                emailHook,
                confidence,
              },
              email: emailTemplate,
            }, null, 2),
          },
        ],
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  } catch (error) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ error: error.message }),
        },
      ],
      isError: true,
    };
  }
});

// Helper: Validate if name is actually a person's name (not brand name)
function isValidPersonName(name) {
  if (!name) return false;

  const lowerName = name.toLowerCase().trim();

  // Filter out common brand/business words
  const businessWords = [
    'maison', 'studio', 'brand', 'co', 'inc', 'ltd', 'llc',
    'shop', 'store', 'boutique', 'atelier', 'house', 'collection',
    'label', 'design', 'clothing', 'apparel', 'fashion', 'beauty',
    'goods', 'company', 'trading', 'group', 'collective'
  ];

  // If name is just a business word, it's not a person
  if (businessWords.includes(lowerName)) return false;

  // If name contains common business patterns
  if (lowerName.includes('&') || lowerName.includes(' co') || lowerName.includes(' inc')) {
    return false;
  }

  // If name is all caps or camelCase, likely a brand name
  if (name === name.toUpperCase() && name.length > 3) return false;

  // If name is very short (1-2 chars), probably not a real name
  if (name.length <= 2) return false;

  return true;
}

// Helper: Extract brand name from Instagram or website
function getBrandName(username, websiteUrl) {
  // Prefer username, clean it up
  if (username) {
    // Remove common prefixes/suffixes
    let brandName = username
      .replace(/^@/, '')
      .replace(/official$/i, '')
      .replace(/store$/i, '')
      .replace(/shop$/i, '')
      .trim();

    // Try to format compound brand names (e.g., "manuatelier" → "manu atelier")
    const brandSuffixes = ['atelier', 'studio', 'maison', 'house', 'shop', 'store', 'boutique', 'label', 'collective', 'design', 'co'];
    for (const suffix of brandSuffixes) {
      const regex = new RegExp(`(.+)(${suffix})$`, 'i');
      const match = brandName.match(regex);
      if (match && match[1] && match[2]) {
        // Found a compound word, add space
        brandName = `${match[1]} ${match[2]}`;
        break;
      }
    }

    return brandName;
  }

  // Fallback to website domain
  try {
    const domain = new URL(websiteUrl).hostname;
    return domain.replace('www.', '').split('.')[0];
  } catch {
    return 'there';
  }
}

// Helper: Generate natural email template
function generateEmailTemplate(service, hook, username, contactName, location, websiteData) {
  // Get brand name for subject line
  const brandName = getBrandName(username, websiteData.url);
  const subjectLine = `${brandName.toUpperCase()} X STUDIO INTANGIBLE`;

  // Check if contactName is the same as brand name (likely founder/owner, not marketing contact)
  const isContactBrandName = contactName && (
    (brandName && contactName.toLowerCase().includes(brandName.toLowerCase())) ||
    (username && username.toLowerCase().includes(contactName.toLowerCase()))
  );

  // Only use first name if:
  // 1. It's a valid person name
  // 2. It's NOT the same as brand name or part of Instagram username
  // 3. It doesn't look like a role/title (e.g., "Marketing Team")
  const firstName = (contactName &&
                     isValidPersonName(contactName) &&
                     !isContactBrandName &&
                     !contactName.toLowerCase().includes('team') &&
                     !contactName.toLowerCase().includes('manager') &&
                     !contactName.toLowerCase().includes('director'))
    ? contactName.split(' ')[0]
    : '';

  // Varied opening lines - pick randomly for natural variation
  const openings = [
    "We haven't been properly introduced yet, I'm James, a British cinematographer based in Paris.",
    "Quick intro - I'm James, British cinematographer currently in Paris.",
    "I know this is a bit random, but I'm James, a cinematographer based in Paris.",
    "This might be out of the blue, but I'm James. British cinematographer, working out of Paris.",
    "I'm James - British cinematographer based in Paris.",
  ];
  const randomOpening = openings[Math.floor(Math.random() * openings.length)];

  // Varied P.S. endings
  const psVariations = [
    "P.S. I already spotted a couple of images that would be perfect.",
    "P.S. Already have ideas for 3-4 of your pieces.",
    "P.S. Saw a few shots on your site that would translate really well.",
    "P.S. I've got a couple specific pieces in mind already.",
  ];
  const randomPS = psVariations[Math.floor(Math.random() * psVariations.length)];

  const templates = {
    'Subtle AI Motion (Cinemagraphs)': {
      subject: subjectLine,
      body: `Hey${firstName ? ' ' + firstName : ''}!\n\n${randomOpening} I came across your work and was genuinely impressed by the quality of your product photography.\n\nI'm part of Studio Intangible. We create interactive moving images from static product shots - basically, your customers hover over an image on your site and it subtly comes to life. A piece of fabric catching the breeze, a detail catching the light.\n\nYour visual aesthetic would translate really well. Would it be crazy to send over a quick test?\n\nLooking forward to the possibilities!\n\nAll the best,\nJames\n\nStudio Intangible\nintangible.tv • @studio.in.tangible\n\n${randomPS}`,
    },
    'Creative AI Imagery': {
      subject: subjectLine,
      body: `Hey${firstName ? ' ' + firstName : ''}!\n\n${randomOpening} Your work came across my feed and I was really taken by the strong visual identity.\n\nI'm part of Studio Intangible. We craft creative moving images and AI-generated visuals for lookbooks and editorial work. Basically, your customers explore your site, and as they hover over a photo, it subtly comes to life. Plus it generates extra content for your socials.\n\nWe're currently inviting just a few hand-selected brands whose aesthetic truly resonates. Would it be crazy for us to send over a quick test?\n\nIf you're curious we'll send it over, if it's not your thing, no worries!\n\nAll the best,\nJames\n\nStudio Intangible\nintangible.tv • @studio.in.tangible\n\n${randomPS}`,
    },
    'Full Production/Video Services': {
      subject: subjectLine,
      body: `Hey${firstName ? ' ' + firstName : ''}!\n\n${randomOpening} I noticed you're already investing in video content, which is brilliant.\n\nI'm part of Studio Intangible. We do full video production for fashion and lifestyle brands - mostly product shoots and editorial campaigns. Concept to final cut, that sort of thing.\n\nIf you're ever looking to scale up production or try something new, happy to chat about what makes sense${location ? ' for ' + location : ''}.\n\nLooking forward to the possibilities!\n\nAll the best,\nJames\n\nStudio Intangible\nintangible.tv • @studio.in.tangible`,
    },
    'Photography Consultation': {
      subject: subjectLine,
      body: `Hey${firstName ? ' ' + firstName : ''}!\n\n${randomOpening} I came across your work and think there's real potential to elevate your product visuals.\n\nI'm part of Studio Intangible, and we help smaller brands with product photography - usually focusing on lighting and consistency.\n\nIf you're handling shoots yourself and want a quick review, I'm happy to give feedback (no charge, just genuinely helpful).\n\nLet me know!\n\nAll the best,\nJames\n\nStudio Intangible\nintangible.tv • @studio.in.tangible`,
    },
    'E-commerce Hover Animations': {
      subject: subjectLine,
      body: `Hey${firstName ? ' ' + firstName : ''}!\n\n${randomOpening} Your products caught my eye online.\n\nI'm part of Studio Intangible. We create interactive moving images from e-commerce stills - basically, your customers browse your store, and every time they hover over a product photo it subtly comes to life. These kinds of interactions tend to increase both engagement and conversion.\n\nWould it be crazy to send over a quick test with one of your images? If it's not your cup of tea, no worries!\n\nLooking forward to the possibilities!\n\nAll the best,\nJames\n\nStudio Intangible\nintangible.tv • @studio.in.tangible\n\n${randomPS}`,
    },
  };

  return templates[service] || {
    subject: subjectLine,
    body: `Hey${firstName ? ' ' + firstName : ''}!\n\n${randomOpening} I came across your work and was genuinely impressed.\n\nI'm part of Studio Intangible, and we work with brands on creative production. Thought there might be a fit worth exploring.\n\nLet me know if you'd be curious to chat!\n\nAll the best,\nJames\n\nStudio Intangible\nintangible.tv • @studio.in.tangible`,
  };
}

// Start server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Brand Analyzer MCP server running on stdio');
}

main().catch((error) => {
  console.error('Server error:', error);
  process.exit(1);
});
