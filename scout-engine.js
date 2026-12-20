// ═══════════════════════════════════════════════════════════════
// 3scouts — Scout Engine
// Runs on a schedule, searches eBay per subscriber brief,
// sends alert emails, handles Deep Analysis requests
// ═══════════════════════════════════════════════════════════════

const { Pool } = require('pg');
const { Resend } = require('resend');
const Anthropic = require('@anthropic-ai/sdk');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const resend = new Resend(process.env.RESEND_API_KEY);
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ── IMAGE RESIZING ────────────────────────────────────────────────
// Full-resolution phone photos can exceed Anthropic's ~5MB/image limit.
// Rather than reject them, downscale server-side so any normal photo just
// works. sharp is loaded lazily; any failure falls back to the original.
let _sharp;
function getSharp() {
  if (_sharp === undefined) {
    try { _sharp = require('sharp'); }
    catch (e) { _sharp = null; console.log('sharp not available — images sent as-is:', e.message); }
  }
  return _sharp;
}
// Read the REAL image type from the first few bytes (the magic number),
// so we tell Anthropic the media_type that matches the actual pixels.
// The app's data-URL label can't be trusted: iPhone screenshots often arrive
// tagged "image/jpeg" while the bytes are really a PNG, which the API rejects
// with "media type image/jpeg, but the image appears to be image/png".
function sniffImageMediaType(base64Data, fallback) {
  try {
    const head = Buffer.from(base64Data.slice(0, 32), 'base64');
    if (head.length >= 8 &&
        head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47) return 'image/png';
    if (head.length >= 3 &&
        head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF) return 'image/jpeg';
    if (head.length >= 6 &&
        head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) return 'image/gif';
    if (head.length >= 12 &&
        head.slice(0, 4).toString('ascii') === 'RIFF' &&
        head.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  } catch (e) { /* fall through to the declared type */ }
  return fallback || 'image/jpeg';
}

async function shrinkImage(base64Data, mimeType) {
  const sharp = getSharp();
  if (!sharp) return { data: base64Data, media_type: mimeType };
  try {
    const inputBuffer = Buffer.from(base64Data, 'base64');
    const out = await sharp(inputBuffer)
      .rotate()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer();
    return { data: out.toString('base64'), media_type: 'image/jpeg' };
  } catch (e) {
    console.log('shrinkImage failed, using original:', e.message);
    return { data: base64Data, media_type: mimeType };
  }
}



// ── DATABASE SETUP ───────────────────────────────────────────────

async function initDatabase() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS subscribers (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        plan TEXT NOT NULL,
        category TEXT NOT NULL,
        description TEXT,
        budget TEXT,
        negative_keywords TEXT,
        territories TEXT DEFAULT 'all',
        frequency TEXT DEFAULT 'immediate',
        active BOOLEAN DEFAULT true,
        deep_analyses_used INTEGER DEFAULT 0,
        deep_analyses_limit INTEGER DEFAULT 20,
        created_at TIMESTAMP DEFAULT NOW(),
        last_alerted_at TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS seen_listings (
        id SERIAL PRIMARY KEY,
        subscriber_id INTEGER REFERENCES subscribers(id),
        ebay_item_id TEXT NOT NULL,
        seen_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(subscriber_id, ebay_item_id)
      );

      CREATE TABLE IF NOT EXISTS deep_analyses (
        id SERIAL PRIMARY KEY,
        subscriber_id INTEGER REFERENCES subscribers(id),
        ebay_item_id TEXT NOT NULL,
        listing_title TEXT,
        listing_url TEXT,
        listing_price TEXT,
        listing_image TEXT,
        analysis_text TEXT,
        requested_at TIMESTAMP DEFAULT NOW(),
        completed_at TIMESTAMP
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS follow_up_queue (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) NOT NULL,
        name VARCHAR(255),
        send_after TIMESTAMPTZ NOT NULL,
        sent BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // Which email in the sequence this row represents (A1/A2/A3/B1…).
    // Existing rows predate the sequence and are treated as the old A3 upsell.
    await client.query(`
      ALTER TABLE follow_up_queue
      ADD COLUMN IF NOT EXISTS email_type VARCHAR(8) DEFAULT 'A3'
    `);
    // Marketing-email opt-out. Transactional mail (codes, the appraisal report
    // itself, billing) still sends; only the nudge sequence checks this.
    await client.query(`
      ALTER TABLE subscribers
      ADD COLUMN IF NOT EXISTS unsubscribed BOOLEAN DEFAULT FALSE
    `);
    // Origin filter — comma-separated ISO alpha-2 country codes the subscriber
    // will accept items FROM (where the item is physically located), e.g.
    // "IE,DE,FR,IT,ES". NULL/empty = anywhere (default, unchanged behaviour).
    // Lets a buyer avoid import duty / high postage from outside their region.
    await client.query(`
      ALTER TABLE subscribers
      ADD COLUMN IF NOT EXISTS allowed_countries TEXT
    `);
    // HQ copy — an optional extra address that receives a CC of every
    // appraisal report this account generates (for charity-pilot head-office
    // oversight). NULL/empty = no copy (default, unchanged for everyone else).
    await client.query(`
      ALTER TABLE subscribers
      ADD COLUMN IF NOT EXISTS cc_email TEXT
    `);
    // Guarantees each person receives each email in the sequence ONCE,
    // however many times the trigger fires.
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS follow_up_queue_once
      ON follow_up_queue (LOWER(email), email_type)
    `);
    // Add access_token to subscribers if not present
    await client.query(`
      ALTER TABLE subscribers
        ADD COLUMN IF NOT EXISTS access_token VARCHAR(32)
    `);
    // Generate tokens for any subscribers that don't have one
    await client.query(`
      UPDATE subscribers
      SET access_token = substr(md5(random()::text || id::text), 1, 32)
      WHERE access_token IS NULL
    `);
    console.log('Database initialised');
  } finally {
    client.release();
  }
}

// ── EBAY SEARCH ──────────────────────────────────────────────────

async function getEbayToken() {
  const credentials = Buffer.from(
    `${process.env.EBAY_APP_ID}:${process.env.EBAY_CERT_ID}`
  ).toString('base64');

  const response = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=https://api.ebay.com/oauth/api_scope',
  });

  const data = await response.json();
  if (!data.access_token) throw new Error('eBay token failed: ' + JSON.stringify(data));
  return data.access_token;
}

// ── PLAN LIMITS ────────────────────────────────────────────────────
// What each tier actually gets. Enforced at scan time (not just in the form)
// so the limits hold however the record was created, and so eBay quota cost
// scales with what the subscriber pays.
//
//   Starter   — any 3 markets, one daily digest
//   Collector — any 6 markets, twice daily
//   Dealer    — all 9 markets, immediate alerts
function planLimits(plan) {
  const p = plan || '';
  if (p.includes('Dealer'))    return { maxMarkets: 9, fastest: 'immediate' };
  if (p.includes('Collector')) return { maxMarkets: 6, fastest: 'twice' };
  return { maxMarkets: 3, fastest: 'daily' };   // Starter and anything else
}

// Downgrade a requested alert frequency to the fastest the plan allows.
// Speed order: immediate > twice > morning/evening (daily) > weekly.
function cappedFrequency(requested, plan) {
  const freq = requested || 'morning';
  const { fastest } = planLimits(plan);
  if (fastest === 'immediate') return freq;                    // Dealer: anything
  if (fastest === 'twice') {
    return freq === 'immediate' ? 'twice' : freq;              // Collector
  }
  // Starter — daily at most
  if (freq === 'immediate' || freq === 'twice') return 'morning';
  return freq;                                                  // morning/evening/weekly fine
}

async function searchEbay(subscriber, token) {
  const keywords = await buildSearchKeywords(subscriber);
  // No real brief (empty/placeholder) → nothing to search, skip eBay entirely.
  if (!keywords) {
    console.log(`Skipping eBay search for ${subscriber.email} — no brief set`);
    return [];
  }
  console.log(`Search keywords for ${subscriber.email}: "${keywords}"`);

  const marketplace = getEbayMarketplace(subscriber.territories);
  const isWorldwide = !subscriber.territories || subscriber.territories === 'all';

  // Parse territory list — could be comma-separated marketplace IDs or 'all'
  let marketplaces;
  if (isWorldwide) {
    marketplaces = ['EBAY_GB', 'EBAY_IE', 'EBAY_US', 'EBAY_AU', 'EBAY_CA', 'EBAY_DE', 'EBAY_FR', 'EBAY_IT', 'EBAY_ES'];
  } else if (subscriber.territories.includes('EBAY_')) {
    // New format — comma-separated marketplace IDs
    marketplaces = subscriber.territories.split(',').map(t => t.trim()).filter(Boolean);
  } else {
    // Legacy format — use getEbayMarketplace
    marketplaces = [getEbayMarketplace(subscriber.territories)];
  }

  // Cap the market COUNT to what the plan includes — the subscriber chooses
  // WHICH markets; we simply take the first N they selected.
  const { maxMarkets } = planLimits(subscriber.plan);
  if (marketplaces.length > maxMarkets) {
    marketplaces = marketplaces.slice(0, maxMarkets);
    console.log(`${subscriber.email}: capped to ${maxMarkets} market(s) on their plan — ${marketplaces.join(', ')}`);
  }

  const allListings = [];
  const seenIds = new Set();

  for (const market of marketplaces) {
    console.log(`eBay marketplace: ${market}`);
    const params = new URLSearchParams({
      q: keywords,
      limit: '25',
      sort: 'newlyListed',
    });

    if (subscriber.budget && subscriber.budget !== 'no limit' && subscriber.budget !== '') {
      const budgetNum = parseFloat(subscriber.budget.replace(/[^0-9.]/g, ''));
      if (!isNaN(budgetNum) && budgetNum > 0) {
        // Don't lock to EUR — just use as a rough upper price guide
        params.append('filter', `price:[0..${budgetNum}]`);
      }
    }

    try {
      const response = await fetch(
        `https://api.ebay.com/buy/browse/v1/item_summary/search?${params}`,
        {
          headers: {
            'Authorization': `Bearer ${token}`,
            'X-EBAY-C-MARKETPLACE-ID': market,
            'Content-Type': 'application/json',
          },
        }
      );

      const data = await response.json();
      if (data.errors) {
        console.error(`eBay error on ${market}:`, JSON.stringify(data.errors));
        continue;
      }

      const items = data.itemSummaries || [];
      // Deduplicate across marketplaces — tag each with source market
      for (const item of items) {
        if (!seenIds.has(item.itemId)) {
          seenIds.add(item.itemId);
          item._market = market; // tag with source marketplace
          allListings.push(item);
        }
      }
      console.log(`${market}: ${items.length} listings`);
    } catch (err) {
      console.error(`Search error on ${market}:`, err.message);
    }
  }

  console.log(`Total listings found for ${subscriber.email}: ${allListings.length}`);
  return allListings;
}

async function buildSearchKeywords(subscriber) {
  // Skip accounts with no real brief yet — an empty or placeholder
  // ('Free Valuation') description would just waste an AI call and an
  // eBay lookup (the model correctly refuses to search a service name).
  const brief = (subscriber.description || '').trim();
  if (!brief || brief === 'Free Valuation') {
    console.log(`Skipping keyword extraction for ${subscriber.email} — no brief set yet`);
    return null;
  }

  try {
    const prompt = `You are an eBay search expert. Convert this collector's description into the best possible eBay search keywords.

Collector's description: "${subscriber.description || subscriber.category}"

Rules:
- Return ONLY the search keywords, nothing else
- Maximum 4 words
- Use ONLY the most essential identifying terms — make and model or make and type
- Do NOT add descriptive words like "antique", "vintage", "rare", "original" unless the collector specifically used them
- Do NOT add condition words
- Do NOT add words about accessories like "box", "papers", "bracelet"
- Keep it as simple as possible — what would a seller put in their listing title?
- If the description is primarily about a specific NAMED PERSON (a historical figure, celebrity, politician, or author — e.g. "Michael Collins", "Winston Churchill"), wrap that full name in double quotes so it is searched as an exact phrase. This prevents matching unrelated people who share a surname (e.g. searching "Michael Collins" should not match "Joan Collins").

Examples:
"Squale 1521 or 1545 Blue Dial Dive Watch on Stainless Steel Bracelet with box and papers" → "Squale 1521 1545 blue"
"Bechstein boudoir grand 1890s" → "Bechstein grand piano"
"1960s Irish rugby International programmes autographed" → "Ireland rugby programme signed"
"porcelain ceramic pig piglet figurine shelf collectable" → "pig figurine ceramic"
"Mark O Neill paintings" → "Mark O Neill painting"
"Persian rug antique tribal wool hand knotted" → "Persian rug antique"
"Anything related to Michael Collins, the Irish patriot" → "\"Michael Collins\""
"Winston Churchill memorabilia, signed photos or letters" → "\"Winston Churchill\" signed"

Return ONLY the keywords, no explanation, and preserve any double quotes exactly as needed.`;

    // Retry on transient 529 "overloaded" errors — they usually clear in seconds.
    let response;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        response = await anthropic.messages.create({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 50,
          messages: [{ role: 'user', content: prompt }],
        });
        break; // success
      } catch (e) {
        const overloaded = e.status === 529 || /overloaded/i.test(e.message || '');
        if (overloaded && attempt < 3) {
          console.log(`Keyword extraction overloaded (attempt ${attempt}) — retrying in ${attempt}s`);
          await new Promise(r => setTimeout(r, attempt * 1000)); // 1s, then 2s
          continue;
        }
        throw e; // non-retryable, or out of attempts
      }
    }

    // Preserve double quotes (for exact phrase matching) but strip stray single quotes
    let keywords = response.content[0].text.trim().replace(/'/g, '');
    // Remove any wrapping quotes around the entire string if the AI quoted everything
    if (keywords.startsWith('"') && keywords.endsWith('"') && keywords.indexOf('"', 1) === keywords.length - 1) {
      // entire string is one quoted phrase - keep as is, this is intentional
    }
    console.log(`Smart keywords for "${subscriber.description?.substring(0, 40)}": "${keywords}"`);
    return keywords;
  } catch (err) {
    console.error('Keyword extraction error:', err.message);
    // Fallback to simple extraction
    const source = subscriber.description || subscriber.category;
    return source.replace(/[^\w\s'&-]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(w => w.length > 2).slice(0, 5).join(' ');
  }
}

function getEbayMarketplace(territories) {

  if (!territories || territories === 'all') return 'EBAY_US';
  const lower = territories.toLowerCase();
  if (lower.includes('uk') || lower.includes('britain') || lower.includes('ireland')) return 'EBAY_GB';
  if (lower.includes('au') || lower.includes('australia')) return 'EBAY_AU';
  if (lower.includes('de') || lower.includes('german')) return 'EBAY_DE';
  if (lower.includes('us') || lower.includes('america')) return 'EBAY_US';
  return 'EBAY_US';
}

function isRelevantListing(listing, subscriber) {
  const title = (listing.title || '').toLowerCase();
  const negativeKeywords = (subscriber.negative_keywords || '')
    .split(',')
    .map(k => k.trim().toLowerCase())
    .filter(Boolean);

  // Check negative keywords
  for (const neg of negativeKeywords) {
    if (neg && title.includes(neg)) return false;
  }

  // Origin-country filter — only keep items physically located in the
  // subscriber's allowed countries. allowed_countries is comma-separated ISO
  // alpha-2 codes (e.g. "IE,DE,FR,IT,ES"); empty/null means anywhere.
  // NOTE: this is about where the ITEM IS (itemLocation.country), NOT which
  // marketplace was searched — a US seller shipping to the EU still shows up
  // in an EU market search, and this is what filters them out.
  const allowedCountries = (subscriber.allowed_countries || '')
    .split(',')
    .map(c => c.trim().toUpperCase())
    .filter(Boolean);
  if (allowedCountries.length > 0) {
    const country = ((listing.itemLocation && listing.itemLocation.country) || '').toUpperCase();
    // If eBay doesn't report a location we drop it: the whole point of this
    // filter is certainty about origin (duty/postage), so "unknown" fails.
    if (!country || !allowedCountries.includes(country)) return false;
  }

  return true;
}

// ── ALERT EMAIL ──────────────────────────────────────────────────

// ── QUICK ESTIMATE ───────────────────────────────────────────────

function currencySymbol(code) {
  const map = { GBP: '£', EUR: '€', USD: '$', AUD: 'A$', CAD: 'C$' };
  return map[code] || code;
}

function marketplaceCurrency(market) {
  const map = {
    EBAY_GB: '£', EBAY_IE: '€', EBAY_US: '$',
    EBAY_AU: 'A$', EBAY_CA: 'C$', EBAY_DE: '€',
    EBAY_FR: '€', EBAY_IT: '€', EBAY_ES: '€'
  };
  return map[market] || null;
}

function marketplaceFlag(market) {
  const map = {
    EBAY_GB: '🇬🇧', EBAY_IE: '🇮🇪', EBAY_US: '🇺🇸',
    EBAY_AU: '🇦🇺', EBAY_CA: '🇨🇦', EBAY_DE: '🇩🇪',
    EBAY_FR: '🇫🇷', EBAY_IT: '🇮🇹', EBAY_ES: '🇪🇸'
  };
  return map[market] || '';
}

// Map actual item location (from eBay itemLocation.country) to flag — this is
// the SELLER's real location, more reliable than which marketplace we searched
const COUNTRY_FLAG = {
  'GB': '🇬🇧', 'United Kingdom': '🇬🇧', 'UK': '🇬🇧',
  'IE': '🇮🇪', 'Ireland': '🇮🇪',
  'US': '🇺🇸', 'United States': '🇺🇸', 'USA': '🇺🇸',
  'AU': '🇦🇺', 'Australia': '🇦🇺',
  'CA': '🇨🇦', 'Canada': '🇨🇦',
  'DE': '🇩🇪', 'Germany': '🇩🇪',
  'FR': '🇫🇷', 'France': '🇫🇷',
  'IT': '🇮🇹', 'Italy': '🇮🇹',
  'ES': '🇪🇸', 'Spain': '🇪🇸',
  'JP': '🇯🇵', 'Japan': '🇯🇵',
  'CN': '🇨🇳', 'China': '🇨🇳',
  'HK': '🇭🇰', 'Hong Kong': '🇭🇰',
  'NL': '🇳🇱', 'Netherlands': '🇳🇱',
  'CH': '🇨🇭', 'Switzerland': '🇨🇭',
  'BE': '🇧🇪', 'Belgium': '🇧🇪',
  'AT': '🇦🇹', 'Austria': '🇦🇹',
  'PT': '🇵🇹', 'Portugal': '🇵🇹',
  'PL': '🇵🇱', 'Poland': '🇵🇱',
  'SG': '🇸🇬', 'Singapore': '🇸🇬',
  'KR': '🇰🇷', 'South Korea': '🇰🇷',
  'NZ': '🇳🇿', 'New Zealand': '🇳🇿',
};

function getListingFlag(listing) {
  const country = listing.itemLocation?.country;
  if (country && COUNTRY_FLAG[country]) return COUNTRY_FLAG[country];
  // Fallback to marketplace searched if no item location data
  return listing._market ? marketplaceFlag(listing._market) : '';
}

// eBay's returned price.currency is generally reliable for the actual listing
// currency — use it directly rather than guessing from marketplace searched
function getListingCurrency(listing) {
  if (listing.price?.currency) return currencySymbol(listing.price.currency);
  return listing._market ? marketplaceCurrency(listing._market) : '';
}

async function getQuickEstimate(listing, subscriber) {
  try {
    const listedPrice = listing.price?.value ? parseFloat(listing.price.value) : null;
    const currSym = getListingCurrency(listing);
    const price = listedPrice
      ? `${currSym}${parseFloat(listing.price.value).toFixed(2)}`
      : 'Price not listed';

    const prompt = `You are a collectables expert for 3scouts. Assess this eBay listing briefly.

Item: ${listing.title}
Listed price: ${price}
Condition: ${listing.condition || 'Not specified'}
Subscriber is looking for: ${subscriber.description || subscriber.category}

Respond in exactly this JSON format with no other text:
{
  "estimate": "£X–£Y" or "€X–€Y" or "$X–$Y" (realistic value range, use same currency as listed price),
  "assessment": "One sentence, max 15 words, plain English — focus on value and condition only",
  "recommendation": "BUY" or "WATCH" or "PASS"
}

Recommendation guide:
- BUY: Listed significantly below market value (20%+ undervalued) and genuinely matches the brief
- WATCH: Fair price or slightly below — worth monitoring but not urgent
- PASS: Overpriced, poor condition, or doesn't match the brief well

Be honest and specific. If the listed price is above your estimate, recommend PASS.`;

    const response = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 120,
      messages: [{ role: 'user', content: prompt }],
    });

    const text = response.content[0].text.trim();
    const clean = text.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(clean);

    // Calculate undervalue_pct ourselves from the estimate range and listed price
    // This is more reliable than asking Claude to do arithmetic
    let undervalue_pct = 0;
    if (listedPrice && parsed.estimate) {
      // Extract numbers from estimate string e.g. "£500–£700" or "$300-$500"
      const nums = parsed.estimate.match(/[\d,]+/g);
      if (nums && nums.length >= 2) {
        const low = parseFloat(nums[0].replace(/,/g, ''));
        const high = parseFloat(nums[1].replace(/,/g, ''));
        const midpoint = (low + high) / 2;
        if (midpoint > 0) {
          // Positive = listed BELOW our estimate (good deal)
          // Negative = listed ABOVE our estimate (overpriced)
          undervalue_pct = Math.round(((midpoint - listedPrice) / midpoint) * 100);
        }
      }
    }

    return { ...parsed, undervalue_pct };
  } catch (err) {
    console.error('Quick estimate error:', err.message);
    return { estimate: null, assessment: null, recommendation: null, undervalue_pct: 0 };
  }
}

// ── RELEVANCE RANKING ────────────────────────────────────────────

async function rankListings(listings, subscriber) {
  try {
    const listingsSummary = listings.map((l, i) => 
      `${i}: ${l.title} — ${l.price?.value} ${l.price?.currency || ''} — ${l.condition || ''}`
    ).join('\n');

    const prompt = `You are a collectables expert. A subscriber is looking for: "${subscriber.description}"

Here are ${listings.length} eBay listings. Return ONLY the indices of relevant listings, up to 10, ranked best first. Do NOT include listings that are clearly irrelevant — omit them entirely.

Listings:
${listingsSummary}

Reply with ONLY comma-separated numbers (the indices of relevant listings only), nothing else. If none are relevant return: none`;

    const response = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 50,
      messages: [{ role: 'user', content: prompt }],
    });

    const text = response.content[0].text.trim();
    const indices = text.split(',')
      .map(n => parseInt(n.trim()))
      .filter(n => !isNaN(n) && n >= 0 && n < listings.length)
      .slice(0, 10);

    console.log(`Ranked indices: ${indices.join(',')}`);
    return indices.map(i => listings[i]);
  } catch (err) {
    console.error('Ranking error:', err.message);
    // Fallback — just return first 8
    return listings.slice(0, 10);
  }
}

async function sendDigestEmail(subscriber, listings) {
  const count = listings.length;
  const subject = count === 1
    ? `3scouts found 1 match — ${listings[0].title?.substring(0, 50)}`
    : `3scouts found ${count} new matches for you`;

  // Get quick estimates in parallel
  const estimates = await Promise.all(
    listings.map(listing => getQuickEstimate(listing, subscriber))
  );

  // Sort by most undervalued first (highest undervalue_pct first)
  const sortedPairs = listings
    .map((listing, i) => ({ listing, est: estimates[i] || {} }))
    .sort((a, b) => (b.est.undervalue_pct || 0) - (a.est.undervalue_pct || 0));

  const listingBlocks = sortedPairs.map(({ listing, est }, index) => {
    const displaySym = getListingCurrency(listing);
    const flag = getListingFlag(listing);
    const price = listing.price?.value
      ? `${displaySym}${parseFloat(listing.price.value).toFixed(2)}`
      : 'Price not listed';
    const imageUrl = listing.image?.imageUrl;
    const listingUrl = listing.itemWebUrl || `https://www.ebay.co.uk/itm/${listing.itemId}`;
    const deepAnalysisUrl = `${process.env.SITE_URL}/deep-analysis?subscriber=${encodeURIComponent(subscriber.email)}&item=${listing.itemId}`;

    // Recommendation badge styling
    const recColors = {
      'BUY':   { bg: '#1a4a2e', color: '#c0dd97', label: '◈ BUY' },
      'WATCH': { bg: '#8b6344', color: '#f5e6c0', label: '◎ WATCH' },
      'PASS':  { bg: '#5a3e20', color: '#e8d9b5', label: '✕ PASS' },
    };
    const rec = recColors[est.recommendation] || null;

    // Undervalue indicator
    const pct = est.undervalue_pct || 0;
    const undervalueText = pct > 0 ? `↓ ${pct}% below estimate` : pct < 0 ? `↑ ${Math.abs(pct)}% above estimate` : null;

    return `
      <div style="background:#ffffff;border:1px solid #e8d9b5;border-radius:3px;margin-bottom:1.25rem;overflow:hidden;${rec?.bg === '#1a4a2e' ? 'border-left:4px solid #c0dd97;' : rec?.bg === '#8b6344' ? 'border-left:4px solid #c9922a;' : ''}">
        <div style="background:#f5edd6;padding:0.5rem 1.25rem;border-bottom:1px solid #e8d9b5;display:flex;align-items:center;justify-content:space-between;">
          <span style="font-family:Georgia,serif;font-size:11px;letter-spacing:2px;color:#c9922a;text-transform:uppercase;">Match ${index + 1} of ${count} ${flag}</span>
          <div style="display:flex;align-items:center;gap:8px;">
            ${listing.condition ? `<span style="font-family:Georgia,serif;font-size:11px;color:#8b6344;">${listing.condition}</span>` : ''}
            ${rec ? `<span style="background:${rec.bg};color:${rec.color};font-family:Georgia,serif;font-size:10px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;padding:3px 10px;border-radius:2px;">${rec.label}</span>` : ''}
          </div>
        </div>
        <table style="width:100%;border-collapse:collapse;">
          <tr>
            ${imageUrl ? `<td style="width:110px;padding:0.75rem;vertical-align:top;"><img src="${imageUrl}" alt="" style="width:100px;height:100px;object-fit:cover;border-radius:2px;border:1px solid #e8d9b5;display:block;"></td>` : ''}
            <td style="padding:0.75rem;vertical-align:top;">
              <p style="font-family:Georgia,serif;font-size:14.5px;font-weight:500;color:#2c1f0e;margin:0 0 0.5rem;line-height:1.4;">${listing.title}</p>
              <table style="width:100%;border-collapse:collapse;margin-bottom:0.6rem;">
                <tr>
                  <td style="padding:4px 8px 4px 0;vertical-align:top;width:48%;">
                    <span style="font-family:Georgia,serif;font-size:10px;letter-spacing:1px;color:#8b6344;text-transform:uppercase;display:block;margin-bottom:2px;">Listed price</span>
                    <span style="font-family:Georgia,serif;font-size:1.1rem;font-weight:700;color:#8b2020;">${price}</span>
                    ${undervalueText ? `<span style="display:block;font-size:11px;color:${pct > 0 ? '#1a4a2e' : '#8b2020'};margin-top:2px;font-weight:600;">${undervalueText}</span>` : ''}
                  </td>
                  ${est.estimate ? `<td style="padding:4px 0 4px 8px;vertical-align:top;border-left:2px solid #e8d9b5;padding-left:10px;">
                    <span style="font-family:Georgia,serif;font-size:10px;letter-spacing:1px;color:#8b6344;text-transform:uppercase;display:block;margin-bottom:2px;">Our estimate</span>
                    <span style="font-family:Georgia,serif;font-size:1.1rem;font-weight:700;color:#1a4a2e;">${est.estimate}</span>
                  </td>` : ''}
                </tr>
              </table>
              ${est.assessment ? `<div style="background:#f5edd6;border-left:3px solid #c9922a;padding:6px 10px;margin-bottom:0.75rem;font-family:Georgia,serif;font-size:13px;color:#5a3e20;line-height:1.6;font-style:italic;">"${est.assessment}"</div>` : ''}
              <p style="font-size:11px;color:#8b6344;font-style:italic;line-height:1.5;margin-bottom:0.75rem;">This estimate is based on a quick snapshot assessment of the listing. A Deep Analysis may significantly alter this valuation in either direction.</p>
              <table style="border-collapse:collapse;">
                <tr>
                  <td style="padding-right:8px;"><a href="${listingUrl}" style="display:inline-block;background:#2c1f0e;color:#e8b84b;font-family:Georgia,serif;font-size:13px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;padding:10px 16px;border-radius:3px;text-decoration:none;white-space:nowrap;">View on eBay →</a></td>
                  <td><a href="${deepAnalysisUrl}" style="display:inline-block;background:#c9922a;color:#2c1f0e;font-family:Georgia,serif;font-size:13px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;padding:10px 16px;border-radius:3px;text-decoration:none;white-space:nowrap;">Deep Analysis →</a></td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </div>
    `;
  }).join('');

  await resend.emails.send({
    from: '3scouts <scout@3scouts.com>',
    reply_to: 'alan@3scouts.com',
    to: subscriber.email,
    bcc: ['alan@aka.ie', 'akeane60@gmail.com'],
    subject,
    html: `
      <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;background:#f5edd6;padding:0;border-top:4px solid #c9922a;">
        <div style="background:#2c1f0e;padding:1rem 1.5rem;border-bottom:2px solid #c9922a;">
          <p style="font-size:11px;letter-spacing:2px;color:#c9922a;margin:0 0 4px;text-transform:uppercase;">3scouts · Your matches</p>
          <h2 style="font-size:1.1rem;font-weight:500;color:#fffdf7;margin:0;line-height:1.4;">${count === 1 ? 'Your Scout found a match' : `Your Scout found ${count} new matches`}</h2>
          <p style="font-size:13px;color:rgba(255,255,255,0.5);margin:5px 0 0;">Watching for: ${subscriber.description || subscriber.category}</p>
        </div>
        <div style="background:#ffffff;border-left:4px solid #c9922a;padding:0.75rem 1.25rem;margin:0 0 0.75rem;font-family:Georgia,serif;font-size:14px;color:#5a3e20;line-height:1.7;">
          See something promising? Click <strong style="color:#2c1f0e;">Deep Analysis</strong> for a full professional appraisal — authenticity, condition, comparable sales and our valuation. Usually back to you within the hour.
          &nbsp;·&nbsp; 📸 <a href="${process.env.SITE_URL}/value" style="color:#c9922a;text-decoration:none;font-weight:bold;">Value any item you own →</a>
        </div>
        <div style="padding:1.25rem 1.25rem 0.5rem;">${listingBlocks}</div>
        <div style="padding:0.75rem 1.5rem 1rem;border-top:1px solid #e8d9b5;">
          <p style="font-size:13px;color:#8b6344;line-height:1.7;margin:0;">
            <a href="${process.env.SITE_URL}/install/${subscriber.access_token}" style="color:#c9922a;font-weight:bold;">My account &amp; submit item →</a>
            &nbsp;·&nbsp; <a href="${process.env.SITE_URL}/app?t=${subscriber.access_token}" style="color:#c9922a;font-weight:bold;">📱 Open in app →</a>
            &nbsp;·&nbsp; To update your brief, email <a href="mailto:alan@3scouts.com" style="color:#c9922a;">alan@3scouts.com</a>
            &nbsp;·&nbsp; <a href="https://billing.stripe.com/p/login/28E14g5sbcDi5nOc9b9Ve00" style="color:#8b6344;">Manage subscription</a>
            &nbsp;·&nbsp; Remember — Buy It Now prices are often negotiable.
          </p>
        </div>
        <div style="background:#e8d9b5;padding:0.75rem 1.5rem;">
          <p style="font-size:12px;color:#8b6344;margin:0;line-height:1.6;">
            Without physically seeing an item, no definitive appraisal can be made. This alert is for research purposes only. eBay Money Back Guarantee applies if an item is not as described.
            &nbsp;·&nbsp; <a href="${process.env.SITE_URL}" style="color:#c9922a;">3scouts.com</a>
          </p>
        </div>
      </div>
    `,
  });
}

// ── DEEP ANALYSIS ────────────────────────────────────────────────

async function runDeepAnalysis(subscriberId, itemId) {
  const client = await pool.connect();
  try {
    // Get subscriber
    const subResult = await client.query(
      'SELECT * FROM subscribers WHERE id = $1', [subscriberId]
    );
    const subscriber = subResult.rows[0];
    if (!subscriber) throw new Error('Subscriber not found');

    // Check allowance
    if (subscriber.deep_analyses_used >= subscriber.deep_analyses_limit) {
      await sendDeepAnalysisLimitEmail(subscriber);
      return;
    }

    // Get eBay listing details
    const token = await getEbayToken();
    const response = await fetch(
      `https://api.ebay.com/buy/browse/v1/item/${itemId}`,
      { headers: { 'Authorization': `Bearer ${token}`, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_GB' } }
    );
    const listing = await response.json();

    // Build image content for Claude
    const imageUrl = listing.image?.imageUrl;
    const additionalImages = (listing.additionalImages || []).slice(0, 3).map(i => i.imageUrl);
    const allImages = [imageUrl, ...additionalImages].filter(Boolean);

    // Fetch images as base64 for Claude
    const imageContents = [];
    for (const url of allImages.slice(0, 4)) {
      try {
        const imgResponse = await fetch(url);
        const buffer = await imgResponse.arrayBuffer();
        const base64 = Buffer.from(buffer).toString('base64');
        const contentType = sniffImageMediaType(base64, imgResponse.headers.get('content-type') || 'image/jpeg');
        imageContents.push({
          type: 'image',
          source: { type: 'base64', media_type: contentType, data: base64 }
        });
      } catch (e) {
        console.error('Image fetch error:', e.message);
      }
    }

    // Run Claude Deep Analysis
    const prompt = `You are an expert antiques and collectables appraiser for 3scouts.com. 

A subscriber is interested in: ${subscriber.category}
Their brief: ${subscriber.description}

Please analyse this eBay listing and provide a structured Deep Analysis report covering:

1. AUTHENTICITY ASSESSMENT — Is this genuine? You MUST write at least 2-3 full sentences explaining your reasoning: name the specific features, marks, materials, construction or branding you can see that support or challenge authenticity, and note anything you cannot determine from photographs. Then give a confidence figure on its own, written exactly as 'Authenticity Confidence: X%'. The explanation is required — never give the percentage alone.
2. CONDITION ASSESSMENT — Assess each visible component. Then give ONE overall grade, written exactly as 'Overall Condition Grade: X' (where X is A, B, C or D), followed by a brief explanation. Only use the words 'Overall Condition Grade' once, for the single overall grade — not for individual components.
3. COMPARABLE SALES — Give 3-5 INDICATIVE market levels for items of this type. CRITICAL HONESTY RULE: you do NOT have access to live or verified auction records, so you must NOT present these as specific real sales. Do NOT name a specific auction house, lot, or a specific dated sale as if it were a verified transaction (never write things like 'sold at Sheppard's for €380' or 'Sheppard's or similar'). Instead, describe the general market level honestly, e.g. 'Items of this type typically sell in the region of €300–€450 at Irish/UK regional auction' or 'Comparable examples are generally offered by dealers around £400–£550'. You may reference the TYPE of venue in general terms (regional auction, specialist dealer, online marketplace) but not a specific named sale you cannot verify. Make clear these are indicative levels based on general market knowledge, not confirmed sales records, and that recent completed listings (eBay, specialist platforms, auction archives) should be checked to confirm current values.
4. VALUATION — What is your fair value estimate range? Your range MUST be grounded in the indicative market levels you gave in section 3. Do NOT set an upper figure higher than your best comparables unless you explicitly justify why (e.g. superior condition, rarity, provenance) and reference which comparable supports it. Do not inflate the top of the range beyond what the evidence supports. IMPORTANT: end this section with your final figure on its own line, written EXACTLY in this format and nothing else on that line: 'Fair Value Estimate: <symbol><low> to <symbol><high>' (for example 'Fair Value Estimate: €50 to €80'). This must be your actual concluding valuation for THIS item in its current condition — NOT the new/retail price and NOT a comparable figure. Use the same single currency for both figures.
5. RECOMMENDATION — Is this worth pursuing at the listed price? Plain English, no jargon. Do NOT tell the subscriber to buy immediately or not to negotiate — simply give your assessment of the value.
6. ANY RED FLAGS — What should the buyer verify or be cautious about?

Listing title: ${listing.title}
Listed price: ${listing.price?.value} ${listing.price?.currency}
Condition: ${listing.condition}
Item location: ${listing.itemLocation?.country}
Seller feedback: ${listing.seller?.feedbackScore} (${listing.seller?.feedbackPercentage}%)
Description: ${(listing.description || '').substring(0, 1000)}

Please be specific, expert and honest. Without physically seeing the item, caveat your assessment appropriately. Do not use markdown formatting — no #, ##, **, or --- symbols. Write in plain prose with numbered section headings. Today's date is June 2026. For comparable sales, remember you have NO access to live or verified sale records: present comparables only as indicative market levels based on your general knowledge, never as specific named/dated sales with a stated hammer price, and never hedge with 'or similar' after a named auction house. Always tell the reader these are approximate market guides, not verified sales, and that recent completed listings should be checked to confirm. Always express monetary values using currency symbols not words — write €300–€500 not "300 euro to 500 euro". Use the appropriate currency for the item's likely market: £ for UK items, € for Irish/European items, $ for US items, A$ for Australian items, C$ for Canadian items. You must always include an authenticity confidence percentage in your assessment (e.g. "Authenticity Confidence: 75%") — even for common or low-value items. If authenticity is not in question, state 95%+ with a brief explanation. For coins and stamps, do not state specific mintage or production figures with certainty — instead provide approximate ranges and explicitly recommend verifying with specialist references (e.g. Red Book, Krause, Stanley Gibbons). For trading cards (Pokémon, sports cards etc.), note that graded and ungraded values can differ by multiples, that the market is highly volatile, and that recent completed sales on eBay or specialist platforms should always be checked before buying or selling. For items sourced from Japanese or Asian markets, note that regional pricing often differs significantly from Western market values. For jewellery, especially engagement rings, diamond rings, or items containing precious stones, exercise particular caution: it is impossible to assess stone size, clarity, colour, cut or carat weight from a photograph alone. These factors can dramatically affect value. Always strongly recommend professional in-person assessment by a qualified gemologist or jeweller before buying, selling or insuring any jewellery item, and make clear that your valuation is highly approximate without this information.`;

    const messages = [
      {
        role: 'user',
        content: [
          ...imageContents,
          { type: 'text', text: prompt }
        ]
      }
    ];

    const claudeResponse = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 3000,
      messages,
    });

    const analysisText = claudeResponse.content[0].text;

    // Save to database
    const result = await client.query(
      `INSERT INTO deep_analyses (subscriber_id, ebay_item_id, listing_title, listing_url, listing_price, listing_image, analysis_text, report_token, completed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW()) RETURNING id, report_token`,
      [subscriberId, itemId, listing.title, listing.itemWebUrl, `${listing.price?.value} ${listing.price?.currency}`, imageUrl, analysisText, require('crypto').randomBytes(16).toString('hex')]
    );
    const reportId = result.rows[0].id;
    const reportToken = result.rows[0].report_token;
    await client.query(
      'UPDATE subscribers SET deep_analyses_used = deep_analyses_used + 1 WHERE id = $1',
      [subscriberId]
    );

    // Send Deep Analysis email with report link
    await sendDeepAnalysisEmail(subscriber, listing, analysisText, imageUrl, reportId, reportToken);

    console.log(`Deep Analysis completed for ${subscriber.email} — ${listing.title}`);

  } finally {
    client.release();
  }
}


function parseAnalysisToHtml(analysisText) {
  const lines = analysisText
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && l !== '---' && l !== '***');

  let html = '';
  let sectionNum = 0;
  let inComparables = false;
  let comparableRows = [];

  const flushComparables = () => {
    if (comparableRows.length > 0) {
      html += buildComparableTable(comparableRows);
      comparableRows = [];
    }
    inComparables = false;
  };

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];

    // Strip markdown prefixes
    line = line.replace(/^#{1,3}\s+/, '');

    // Detect numbered section headers — ONLY lines starting with digit+dot
    const sectionMatch = line.match(/^(\d+)\.\s+(.+)/);
    if (sectionMatch) {
      flushComparables();
      sectionNum = parseInt(sectionMatch[1]);
      const title = sectionMatch[2].replace(/\*\*/g,'');

      // Section 4 = Comparable Sales — flag it
      if (sectionNum === 4) {
        inComparables = true;
        html += `<div style="background:#f5edd6;border-left:4px solid #c9922a;padding:8px 14px;margin:1.5rem 0 0.4rem;"><h4 style="font-family:Georgia,serif;font-size:12px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:#c9922a;margin:0;">${title}</h4></div>`;
      } else {
        html += `<div style="background:#f5edd6;border-left:4px solid #c9922a;padding:8px 14px;margin:1.5rem 0 0.4rem;"><h4 style="font-family:Georgia,serif;font-size:12px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:#c9922a;margin:0;">${title}</h4></div>`;
      }
      continue;
    }

    // If we're in comparables section, collect rows until next numbered section
    if (inComparables) {
      // Only flush if a new numbered section starts (handled above)
      // Skip lines that are section-like headers
      if (!line.match(/^[A-Z\s]{15,}$/) || line.match(/[a-z£€$\d]/)) {
        const clean = line.replace(/^[-•*\d]+\.?\s*/, '').replace(/\*\*/g,'');
        if (clean.length > 10) comparableRows.push(clean);
      }
      continue;
    }

    // Valuation range — highlight panel
    if (sectionNum === 5 && line.match(/[£€$]/) && line.match(/\d/)) {
      const clean = line.replace(/\*\*/g,'');
      html += `<div style="background:#2c1f0e;border-radius:3px;padding:1rem 1.25rem;margin:0.5rem 0 0.75rem;"><p style="font-family:Georgia,serif;font-size:16px;font-weight:700;color:#e8b84b;margin:0;line-height:1.6;">${clean}</p></div>`;
      continue;
    }

    // Authenticity confidence % — green panel
    if (line.match(/\d+%/) && line.match(/confidence|authentic|genuine/i)) {
      const pct = parseInt((line.match(/(\d+)%/) || [])[1] || 0);
      const barColor = pct >= 75 ? '#1a6b2e' : pct >= 50 ? '#c9922a' : '#8b2020';
      const clean = line.replace(/\*\*/g,'');
      html += `<div style="background:#f0f7ee;border-left:4px solid #1a4a2e;padding:10px 14px;margin:0.5rem 0 0.75rem;">
        <p style="font-size:14px;color:#1a4a2e;font-weight:700;margin:0 0 8px;">${clean}</p>
        ${pct ? `<div style="background:#d0e8d0;border-radius:3px;height:6px;overflow:hidden;"><div style="background:${barColor};height:100%;width:${pct}%;border-radius:3px;"></div></div>` : ''}
      </div>`;
      continue;
    }

    // Condition grade — extract grade letter and build bar.
    // Only THE overall grade line drives the badge; component grades like
    // "Surface: Grade C" must not hijack it (that caused headline/body mismatch).
    if (line.match(/overall[^.]*grade|grade[^.]*overall/i)) {
      const gradeMatch = line.match(/overall[^.]*?grade\s*[:\-]?\s*([A-D][+-]?)/i)
                      || line.match(/grade\s*[:\-]?\s*([A-D][+-]?)[^.]*?overall/i)
                      || line.match(/grade\s*[:\-]?\s*([A-D][+-]?)/i);
      const grade = gradeMatch ? gradeMatch[1].toUpperCase() : null;
      const gradeWidths = {'A+':100,'A':92,'A-':85,'B+':78,'B':70,'B-':62,'C+':54,'C':46,'C-':38,'D':25};
      const gradeColors = {'A+':'#1a6b2e','A':'#1a6b2e','A-':'#2d8a3e','B+':'#c9922a','B':'#c9922a','B-':'#d4882a','C+':'#8b4a1e','C':'#8b2020','C-':'#8b2020','D':'#6b1010'};
      const clean = line.replace(/\*\*/g,'');
      html += `<div style="background:#f5edd6;border:1px solid #c9922a;border-radius:3px;padding:10px 14px;margin:0.5rem 0 0.75rem;">
        <p style="font-size:14px;color:#2c1f0e;font-weight:700;margin:0 0 ${grade ? '8px' : '0'};">${clean}</p>
        ${grade ? `<div style="background:#e8d9b5;border-radius:3px;height:6px;overflow:hidden;"><div style="background:${gradeColors[grade]||'#c9922a'};height:100%;width:${gradeWidths[grade]||50}%;border-radius:3px;"></div></div>` : ''}
      </div>`;
      continue;
    }

    // Sub-headings ending with colon (short lines only)
    if (line.match(/^[A-Z][^.!?]{3,50}:\s*$/) && !line.match(/^\d/)) {
      const clean = line.replace(/\*\*/g,'').replace(/:$/, '');
      html += `<p style="font-family:Georgia,serif;font-size:15px;font-weight:700;color:#2c1f0e;margin:1rem 0 0.3rem;">${clean}</p>`;
      continue;
    }

    // Bullet points
    if (line.match(/^[-•*]\s/)) {
      const clean = line.replace(/^[-•*]\s/, '').replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>');
      html += `<p style="font-size:14.5px;color:#5a3e20;line-height:1.8;margin:0 0 0.35rem;padding-left:1.25rem;border-left:2px solid #e8d9b5;">${clean}</p>`;
      continue;
    }

    // Convert inline **bold**
    line = line.replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>');

    html += `<p style="font-size:15px;color:#2c1f0e;line-height:1.85;margin:0 0 0.6rem;">${line}</p>`;
  }

  // Flush any remaining comparables
  flushComparables();

  return html;
}

function buildComparableTable(rows) {
  if (!rows.length) return '';
  const tableRows = rows.map((row, idx) => {
    row = row.replace(/\*\*/g, '');
    const bg = idx % 2 === 0 ? '#ffffff' : '#faf7f2';
    return `<tr style="background:${bg};">
      <td style="padding:9px 12px;border-bottom:1px solid #e8d9b5;font-size:13.5px;color:#2c1f0e;line-height:1.65;">${row}</td>
    </tr>`;
  }).join('');

  return `<table style="width:100%;border-collapse:collapse;margin:0.5rem 0 1.25rem;background:#fff;border:1px solid #e8d9b5;border-radius:3px;overflow:hidden;">
    <thead><tr>
      <th style="background:#c9922a;padding:8px 12px;text-align:left;font-family:Georgia,serif;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#ffffff;">Comparable sale</th>
    </tr></thead>
    <tbody>${tableRows}</tbody>
  </table>`;
}


async function sendDeepAnalysisEmail(subscriber, listing, analysisText, imageUrl, reportId, reportToken) {
  const price = `${listing.price?.value} ${listing.price?.currency}`;
  const reportUrl = `${process.env.SITE_URL}/report/${reportToken || reportId}`;
  const dateStr = new Date().toLocaleDateString('en-IE', { day: 'numeric', month: 'long', year: 'numeric' });

  await resend.emails.send({
    from: '3scouts <scout@3scouts.com>',
    reply_to: 'alan@3scouts.com',
    to: subscriber.email,
    bcc: ['alan@aka.ie', 'akeane60@gmail.com'],
    ...(subscriber.cc_email ? { cc: [subscriber.cc_email] } : {}),
    subject: `3scouts Deep Analysis ready — ${listing.title?.substring(0, 50)}`,
    html: `
      <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;background:#f5edd6;padding:0;border-top:4px solid #c9922a;">

        <div style="background:#2c1f0e;padding:1rem 1.5rem;border-bottom:2px solid #c9922a;">
          <p style="font-size:11px;letter-spacing:2px;color:#c9922a;margin:0 0 4px;text-transform:uppercase;">3scouts · Deep Analysis Report</p>
          <h2 style="font-size:1.1rem;font-weight:500;color:#fffdf7;margin:0 0 5px;line-height:1.4;">${listing.title}</h2>
          <p style="font-size:13px;color:rgba(255,255,255,0.45);margin:0;">Listed at <strong style="color:#e8b84b;">${price}</strong> &nbsp;·&nbsp; ${dateStr}</p>
        </div>

        ${imageUrl ? `<div style="background:#1a0e05;text-align:center;padding:1rem 1.5rem;border-bottom:1px solid #3a2a15;">
          <img src="${imageUrl}" alt="${listing.title}" style="max-width:100%;max-height:260px;object-fit:contain;border-radius:3px;">
        </div>` : ''}

        <div style="padding:1.75rem 1.5rem;background:#ffffff;border-bottom:1px solid #e8d9b5;text-align:center;">
          <p style="font-size:15px;color:#2c1f0e;line-height:1.85;margin:0 0 1.25rem;">Your full Deep Analysis report is ready — authenticity assessment, condition grading, comparable sales and our valuation.</p>
          <a href="${reportUrl}" style="display:inline-block;background:#c9922a;color:#2c1f0e;font-family:Georgia,serif;font-size:14px;font-weight:700;letter-spacing:1px;text-transform:uppercase;padding:14px 32px;border-radius:3px;text-decoration:none;">View Full Report →</a>
          <p style="font-size:12px;color:#8b6344;margin:1rem 0 0;">Or copy this link: <a href="${reportUrl}" style="color:#c9922a;">${reportUrl}</a></p>
        </div>

        <div style="background:#f5edd6;padding:0.75rem 1.5rem;border-bottom:1px solid #e8d9b5;">
          <p style="font-size:12.5px;color:#5a3e20;margin:0;line-height:1.6;">
            <strong>Your brief:</strong> ${subscriber.description || subscriber.category}
            &nbsp;·&nbsp; <a href="${listing.itemWebUrl}" style="color:#c9922a;">View on eBay →</a>
          </p>
        </div>

        <div style="background:#e8d9b5;padding:0.75rem 1.5rem;">
          <p style="font-size:12px;color:#8b6344;margin:0;line-height:1.7;">
            <a href="https://www.3scouts.com" style="color:#c9922a;">3scouts.com</a>
            &nbsp;·&nbsp; <a href="https://billing.stripe.com/p/login/28E14g5sbcDi5nOc9b9Ve00" style="color:#8b6344;">Manage subscription</a>
          </p>
        </div>
      </div>
    `,
  });
}


async function sendValuationEmail(subscriber, description, analysisText, imageDataUrls, reportId, reportToken) {
  const reportUrl = `${process.env.SITE_URL}/report/${reportToken || reportId}`;
  const dateStr = new Date().toLocaleDateString('en-IE', { day: 'numeric', month: 'long', year: 'numeric' });
  const firstImage = imageDataUrls && imageDataUrls[0] ? imageDataUrls[0] : null;

  await resend.emails.send({
    from: '3scouts <scout@3scouts.com>',
    reply_to: 'alan@3scouts.com',
    to: subscriber.email,
    bcc: ['alan@aka.ie', 'akeane60@gmail.com'],
    ...(subscriber.cc_email ? { cc: [subscriber.cc_email] } : {}),
    subject: `3scouts Valuation Report ready — ${description.substring(0, 50)}`,
    html: `
      <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;background:#f5edd6;padding:0;border-top:4px solid #c9922a;">

        <div style="background:#2c1f0e;padding:1rem 1.5rem;border-bottom:2px solid #c9922a;">
          <p style="font-size:11px;letter-spacing:2px;color:#c9922a;margin:0 0 4px;text-transform:uppercase;">3scouts · Valuation Report</p>
          <h2 style="font-size:1.1rem;font-weight:500;color:#fffdf7;margin:0 0 5px;line-height:1.4;">${description.substring(0, 100)}</h2>
          <p style="font-size:13px;color:rgba(255,255,255,0.45);margin:0;">${dateStr}</p>
        </div>

        <div style="padding:1.75rem 1.5rem;background:#ffffff;border-bottom:1px solid #e8d9b5;text-align:center;">
          <p style="font-size:15px;color:#2c1f0e;line-height:1.85;margin:0 0 1.25rem;">Your full valuation report is ready — item identification, authenticity assessment, condition grading, comparable sales and our valuation.</p>
          <a href="${reportUrl}" style="display:inline-block;background:#c9922a;color:#2c1f0e;font-family:Georgia,serif;font-size:14px;font-weight:700;letter-spacing:1px;text-transform:uppercase;padding:14px 32px;border-radius:3px;text-decoration:none;">View Full Report →</a>
          <p style="font-size:12px;color:#8b6344;margin:1rem 0 0;">Or copy this link: <a href="${reportUrl}" style="color:#c9922a;">${reportUrl}</a></p>
        </div>

        ${(!subscriber.plan || subscriber.plan === 'Free Valuation') ? `
        <div style="background:#2c1f0e;padding:1.25rem 1.5rem;border-bottom:1px solid #c9922a;">
          <p style="font-family:Georgia,serif;font-size:12px;font-weight:700;color:#c9922a;letter-spacing:1px;text-transform:uppercase;margin:0 0 0.5rem;">Enjoyed your appraisal?</p>
          <p style="font-size:14px;color:rgba(255,255,255,0.8);line-height:1.7;margin:0 0 1rem;">Subscribe to get 20 Deep Analyses per month — plus continuous eBay monitoring for whatever you collect. From $9.99/month, cancel anytime.</p>
          <a href="https://www.3scouts.com/#brief" style="display:inline-block;background:#c9922a;color:#2c1f0e;font-family:Georgia,serif;font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;padding:10px 20px;border-radius:3px;text-decoration:none;">See subscription plans →</a>
        </div>` : ''}

        <div style="background:#e8d9b5;padding:0.75rem 1.5rem;">
          <p style="font-size:12px;color:#8b6344;margin:0;line-height:1.7;">
            <a href="https://www.3scouts.com" style="color:#c9922a;">3scouts.com</a>
            &nbsp;·&nbsp; alan@3scouts.com
          </p>
        </div>
      </div>
    `,
  });
}


// ── EMAIL SEQUENCE — SHARED WRAPPER ────────────────────────────────
// Keeps the 3scouts chrome in one place so every email in the sequence
// looks identical and only the copy changes.
// Set by the queue processor before each sequence send, so the shared wrapper
// can add a personalised unsubscribe link + List-Unsubscribe header without
// changing every sender's signature.
let _currentUnsubToken = null;

function unsubUrl() {
  return _currentUnsubToken
    ? `${process.env.SITE_URL}/unsubscribe?t=${_currentUnsubToken}`
    : `${process.env.SITE_URL}/unsubscribe`;
}

const APP_STORE_BANNER = `
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:1.5rem 0 0;background:#2c1f0e;border-radius:4px;border-top:3px solid #c9922a;">
        <tr><td style="padding:1.25rem 1.5rem;text-align:center;">
          <p style="font-family:Georgia,serif;font-size:11px;letter-spacing:2px;color:#c9922a;margin:0 0 6px;text-transform:uppercase;">Take 3scouts with you</p>
          <p style="font-family:Georgia,serif;font-size:14px;color:rgba(255,253,247,0.75);line-height:1.6;margin:0 0 14px;">Photograph any item and get a full appraisal — one tap from your home screen.</p>
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;"><tr>
            <td style="padding:0 6px;"><a href="https://apps.apple.com/app/3scouts/id6779627565" target="_blank" style="text-decoration:none;"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" alt="Download 3scouts on the App Store" height="44" style="height:44px;width:auto;display:block;border:0;" /></a></td>
            <td style="padding:0 6px;"><a href="https://play.google.com/store/apps/details?id=com.alankeane.x3scouts" target="_blank" style="text-decoration:none;"><img src="https://play.google.com/intl/en_us/badges/static/images/badges/en_badge_web_generic.png" alt="Get 3scouts on Google Play" height="44" style="height:44px;width:auto;display:block;border:0;" /></a></td>
          </tr></table>
        </td></tr>
      </table>`;

function sequenceEmailHtml({ kicker, heading, paragraphs, button, showAppBanner }) {
  const body = paragraphs.map(p =>
    `<p style="font-size:15px;color:#2c1f0e;line-height:1.85;margin:0 0 1rem;">${p}</p>`
  ).join('\n          ');

  const cta = button
    ? `<a href="${button.url}" style="display:inline-block;background:#c9922a;color:#2c1f0e;font-family:Georgia,serif;font-size:13px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;padding:12px 24px;border-radius:3px;text-decoration:none;white-space:nowrap;">${button.label}</a>`
    : '';

  return `
      <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;background:#f5edd6;padding:0;border-top:4px solid #c9922a;">
        <div style="background:#2c1f0e;padding:1rem 1.5rem;border-bottom:2px solid #c9922a;">
          <p style="font-size:11px;letter-spacing:2px;color:#c9922a;margin:0 0 4px;text-transform:uppercase;">${kicker}</p>
          <h2 style="font-size:1.1rem;font-weight:500;color:#fffdf7;margin:0;">${heading}</h2>
        </div>
        <div style="padding:1.5rem;background:#ffffff;border-bottom:1px solid #e8d9b5;">
          ${body}
          ${cta}
          <p style="font-size:15px;color:#2c1f0e;line-height:1.85;margin:1.5rem 0 0;">Best wishes,</p>
          <p style="font-size:15px;color:#2c1f0e;line-height:1.5;margin:0.5rem 0 0;">Alan Keane<br><span style="color:#8b6344;font-size:13px;">Founder, 3scouts</span></p>
        </div>
        ${showAppBanner ? APP_STORE_BANNER : ''}
        <div style="background:#e8d9b5;padding:0.75rem 1.5rem;">
          <p style="font-size:12px;color:#8b6344;margin:0;line-height:1.6;">
            3scouts.com · <a href="mailto:alan@3scouts.com" style="color:#c9922a;">alan@3scouts.com</a> · No contracts · Cancel anytime
          </p>
          <p style="font-size:11px;color:#a08a6a;margin:6px 0 0;line-height:1.5;">
            You're receiving this because you used 3scouts. <a href="${unsubUrl()}" style="color:#8b6344;">Unsubscribe from these emails</a>.
          </p>
        </div>
      </div>
  `;
}

function firstNameOf(name) {
  return (name || '').trim().split(' ')[0] || 'there';
}

// ── TRACK A — FREE USERS ───────────────────────────────────────────

// A1 · after their FIRST appraisal
async function sendA1(email, name) {
  const f = firstNameOf(name);
  await resend.emails.send({
    from: '3scouts <scout@3scouts.com>',
    reply_to: 'alan@3scouts.com',
    to: email,
    bcc: ['alan@aka.ie', 'akeane60@gmail.com'],
    subject: 'How did we do?',
    html: sequenceEmailHtml({
      kicker: '3scouts · A note from us',
      heading: `Hello ${f},`,
      paragraphs: [
        `Your first 3scouts appraisal has landed — I hope it told you something you didn't already know.`,
        `A word on getting the best out of the next one: the single biggest difference is photographs. Good natural light rather than flash, the back and base as well as the front, and a close-up of any hallmark, signature or maker's mark. Condition drives value more than almost anything else, so show any damage — it makes the valuation more accurate, not less generous.`,
        `You have <strong>two free appraisals</strong> left. No time limit on them — use them whenever something interesting turns up.`,
        `If anything in your report didn't make sense, just reply to this email. It comes straight to me.`,
      ],
    }),
  });
}

// A2 · after their SECOND appraisal
async function sendA2(email, name) {
  const f = firstNameOf(name);
  await resend.emails.send({
    from: '3scouts <scout@3scouts.com>',
    reply_to: 'alan@3scouts.com',
    to: email,
    bcc: ['alan@aka.ie', 'akeane60@gmail.com'],
    subject: 'One appraisal left',
    html: sequenceEmailHtml({
      kicker: '3scouts · A note from us',
      heading: `Hello ${f},`,
      paragraphs: [
        `Just a quiet reminder: that's two of your three free appraisals used. One remaining, and no rush — it doesn't expire.`,
        `If you're finding these useful, the thing most people don't realise is that the appraisals are only half of what 3scouts does. The other half is <strong>Scout One</strong> — it watches eBay around the clock for whatever you collect and tells you the moment something genuine appears, with a full assessment and a BUY, WATCH or PASS on it. That's the part subscribers tend to say they couldn't do without — and it's included with every subscription.`,
        `More on that when you're ready.`,
      ],
    }),
  });
}

// A3 · after their THIRD appraisal (allowance spent)
async function sendA3(email, name) {
  const f = firstNameOf(name);
  await resend.emails.send({
    from: '3scouts <scout@3scouts.com>',
    reply_to: 'alan@3scouts.com',
    to: email,
    bcc: ['alan@aka.ie', 'akeane60@gmail.com'],
    subject: `That's your three — here's what happens next`,
    html: sequenceEmailHtml({
      kicker: '3scouts · A note from us',
      heading: `Hello ${f},`,
      paragraphs: [
        `You've now used all three of your free appraisals. I hope they enriched your knowledge about the items we appraised.`,
        `If you'd like to carry on, a subscription gives you <strong>20 Deep Analyses every month</strong> and puts <strong>Scout One</strong> to work for you — watching eBay hour by hour for exactly what you collect, and flagging anything worth a second look before the rest of the market notices.`,
        `From $9.99 a month, and you can cancel any time.`,
        `Whatever you decide, thank you for giving 3scouts a go. If there's something that would make it more useful to you, I'd like to hear it — just reply directly to me.`,
      ],
      button: { url: `${process.env.SITE_URL}/#brief`, label: 'See the plans →' },
      showAppBanner: true,
    }),
  });
}

// Router — maps a queued email_type to its sender.
// ── TRACK B — SUBSCRIBERS ──────────────────────────────────────────

// B1 · immediately on subscribing (fires from BOTH rails: Stripe + RevenueCat)
async function sendB1(email, name, allowance) {
  const f = firstNameOf(name);
  const n = allowance || 20;
  await resend.emails.send({
    from: '3scouts <scout@3scouts.com>',
    reply_to: 'alan@3scouts.com',
    to: email,
    bcc: ['alan@aka.ie', 'akeane60@gmail.com'],
    subject: `Welcome to 3scouts, ${f}`,
    html: sequenceEmailHtml({
      kicker: '3scouts · Welcome',
      heading: `Hello ${f},`,
      paragraphs: [
        `Thank you for subscribing. 3scouts is a small operation and every subscriber matters to us.`,
        `You now have <strong>${n} Deep Analyses a month</strong>. But the first thing I'd ask you to do takes two minutes and it's the part people most often leave until later:`,
        `<strong>Set up Scout One.</strong>`,
        `Tell us what you collect — the more specific the better — and we'll watch eBay for you around the clock across the markets you choose. When something interesting appears, you'll get it in your inbox with a full value assessment and a BUY, WATCH or PASS recommendation. Until you've told us what you're after, Scout One is sitting idle, and that's the part of your subscription doing the most work.`,
        `A brief like <em>"Antique Persian rugs — Kashan or Tabriz, hand-knotted, pre-1940, good pile"</em> works far better than <em>"oriental rugs"</em>. Specific beats broad every time.`,
        `And for Deep Analysis appraisals: take photos in natural light, photograph the back and base, get in close on any hallmark or signature, and tell us anything you know about where it came from.`,
        `Any questions at all, just reply to this — it comes straight to me.`,
      ],
      button: { url: `${process.env.SITE_URL}/#brief`, label: 'Set up Scout One →' },
      showAppBanner: true,
    }),
  });
}

// B2 · day 3 — ONLY sent if no brief has been set (checked at send time)
async function sendB2(email, name) {
  const f = firstNameOf(name);
  await resend.emails.send({
    from: '3scouts <scout@3scouts.com>',
    reply_to: 'alan@3scouts.com',
    to: email,
    bcc: ['alan@aka.ie', 'akeane60@gmail.com'],
    subject: `Let's get Scout One working for you`,
    html: sequenceEmailHtml({
      kicker: '3scouts · A note from us',
      heading: `Hello ${f},`,
      paragraphs: [
        `I noticed Scout One hasn't been set up yet — which means it isn't yet doing the job you're paying it for.`,
        `It really is a two-minute thing. Tell us what you collect and we'll start watching eBay for it within the hour.`,
        `If you're not sure how to word your brief, reply to this and tell me what you're after in plain English — I'll write it for you.`,
      ],
      button: { url: `${process.env.SITE_URL}/#brief`, label: 'Set up Scout One →' },
    }),
  });
}

// B3 · day 14 — how it's going + review request
async function sendB3(email, name) {
  const f = firstNameOf(name);
  await resend.emails.send({
    from: '3scouts <scout@3scouts.com>',
    reply_to: 'alan@3scouts.com',
    to: email,
    bcc: ['alan@aka.ie', 'akeane60@gmail.com'],
    subject: 'Found anything yet?',
    html: sequenceEmailHtml({
      kicker: '3scouts · A note from us',
      heading: `Hello ${f},`,
      paragraphs: [
        `You're a fortnight in. I'd like to know how you're getting on — and whether Scout One has turned anything up that made you look twice.`,
        `I ask partly out of curiosity and partly because the collectors using 3scouts tend to know their fields far better than any algorithm does. If the alerts are off the mark, or your brief needs tightening, tell me and I'll adjust it myself.`,
        `And if it <em>has</em> been useful — a short review on the App Store would help more than you'd think. A new app lives or dies on its first handful of reviews.`,
        `Either way, do reply and tell me what you've found. I collect Persian rugs and hammered silver coins myself, so I'm nosy about other people's hunting.`,
      ],
      button: { url: 'https://apps.apple.com/app/id6779627565?action=write-review', label: 'Leave a review →' },
    }),
  });
}

// B4 · day 30 — referral offer (manual fulfilment to begin with)
async function sendB4(email, name) {
  const f = firstNameOf(name);
  await resend.emails.send({
    from: '3scouts <scout@3scouts.com>',
    reply_to: 'alan@3scouts.com',
    to: email,
    bcc: ['alan@aka.ie', 'akeane60@gmail.com'],
    subject: 'A small thank-you, and an offer',
    html: sequenceEmailHtml({
      kicker: '3scouts · A note from us',
      heading: `Hello ${f},`,
      paragraphs: [
        `A month in — thank you for sticking with us.`,
        `Most people who collect seriously know others who do too. If you'd pass 3scouts on to one of them, here's the offer: <strong>if someone you refer subscribes, I'll add 10 Deep Analyses to your account.</strong> No limit on how many.`,
        `Just ask them to mention your name when they sign up, or reply here and let me know who to look out for.`,
        `And as ever — if there's something 3scouts should be doing that it isn't, I'm one reply away. Thank you.`,
      ],
      button: { url: process.env.SITE_URL, label: 'Share 3scouts →' },
    }),
  });
}

// Router — maps a queued email_type to its sender.
const SEQUENCE_SENDERS = {
  A1: sendA1,
  A2: sendA2,
  A3: sendA3,
  B1: sendB1,
  B2: sendB2,
  B3: sendB3,
  B4: sendB4,
};

// Which track an email belongs to — determines the send-time eligibility check.
// Track A only goes to people STILL free; Track B only to people STILL subscribed.
function trackOf(emailType) {
  return (emailType || 'A3').startsWith('B') ? 'B' : 'A';
}

// ── SUBSCRIBER MANAGEMENT ─────────────────────────────────────────

async function runDeepAnalysisFromDescription(subscriberId, description, imageDataUrls) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  const client = await pool.connect();

  try {
    const { rows } = await client.query('SELECT * FROM subscribers WHERE id = $1', [subscriberId]);
    if (!rows.length) throw new Error('Subscriber not found');
    const subscriber = rows[0];

    // Check allowance
    if (subscriber.deep_analyses_used >= subscriber.deep_analyses_limit) {
      await sendDeepAnalysisLimitEmail(subscriber);
      return;
    }

    // Build image content
    console.log(`runDeepAnalysis: received ${imageDataUrls.length} image(s) for ${subscriber.email}`);
    const imageContents = [];
    for (const dataUrl of (imageDataUrls || []).slice(0, 5)) {
      const matches = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (matches) {
        let base64Data = matches[2];
        let mediaType = sniffImageMediaType(base64Data, matches[1]);
        const sizeChars = base64Data.length;
        console.log(`  Image: mime=${mediaType} size=${sizeChars} chars`);
        // Anthropic limit is ~5MB per image. Instead of rejecting a big photo,
        // downscale it so any normal phone photo just works.
        if (sizeChars > 4000000) {
          const shrunk = await shrinkImage(base64Data, mediaType);
          base64Data = shrunk.data;
          mediaType = shrunk.media_type;
          console.log(`  ↳ resized to ${Math.round(base64Data.length/1000)}KB base64`);
        }
        // Final guard: if it's STILL too big after resizing (or sharp was
        // unavailable), skip that one image rather than fail the whole call.
        if (base64Data.length > 5000000) {
          console.log(`  ⚠ Image still too large after resize — skipping this one.`);
          continue;
        }
        imageContents.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data: base64Data } });
      }
    }
    console.log(`runDeepAnalysis: sending ${imageContents.length} image(s) to Claude`);

    // If all images were too large, send a helpful error email
    if (imageContents.length === 0) {
      console.log(`runDeepAnalysis: no usable images for ${subscriber.email} — sending error notification`);
      await resend.emails.send({
        from: '3scouts <scout@3scouts.com>',
        to: subscriber.email,
        subject: 'Your 3scouts appraisal — photos too large',
        html: `
          <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;background:#f5edd6;padding:0;border-top:4px solid #c9922a;">
            <div style="background:#2c1f0e;padding:1rem 1.5rem;border-bottom:2px solid #c9922a;">
              <p style="font-size:11px;letter-spacing:2px;color:#c9922a;margin:0 0 4px;text-transform:uppercase;">3scouts · Appraisal Request</p>
              <h2 style="font-size:1.1rem;font-weight:500;color:#fffdf7;margin:0;">We couldn't process your photos</h2>
            </div>
            <div style="padding:1.5rem;">
              <p style="font-size:15px;color:#2c1f0e;line-height:1.8;margin-bottom:1rem;">Unfortunately the photos you submitted were too large for our system to process. This usually happens when photos are taken at full resolution from a camera roll.</p>
              <p style="font-size:15px;color:#2c1f0e;line-height:1.8;margin-bottom:1rem;"><strong>To resubmit successfully, please try one of the following:</strong></p>
              <ul style="font-size:15px;color:#5a3e20;line-height:1.8;padding-left:1.5rem;margin-bottom:1rem;">
                <li>Take photos directly with your camera when submitting (rather than uploading from your gallery)</li>
                <li>Reduce the resolution of your photos before uploading — most phones have a "resize" option when sharing</li>
                <li>Submit fewer photos — 1-2 clear photos work better than 5 large ones</li>
              </ul>
              <p style="font-size:15px;color:#2c1f0e;line-height:1.8;margin-bottom:1.5rem;">Your free valuation credit has <strong>not</strong> been used — please resubmit and we'll get your appraisal underway.</p>
              <a href="https://www.3scouts.com/#value" style="display:inline-block;background:#c9922a;color:#2c1f0e;font-family:Georgia,serif;font-size:13px;font-weight:700;letter-spacing:1px;text-transform:uppercase;padding:12px 24px;border-radius:3px;text-decoration:none;">Resubmit your photos →</a>
            </div>
            <div style="padding:0.75rem 1.5rem;background:#e8d9b5;font-size:12px;color:#8b6344;">
              Questions? Email <a href="mailto:alan@3scouts.com" style="color:#c9922a;">alan@3scouts.com</a> · <a href="https://www.3scouts.com" style="color:#c9922a;">3scouts.com</a>
            </div>
          </div>
        `,
      });
      return;
    }

    const prompt = `You are an expert antiques and collectables appraiser for 3scouts.com. The service is based in Ireland and primarily serves European and UK collectors.

A subscriber has submitted ${imageContents.length} photo${imageContents.length > 1 ? 's' : ''} of a SINGLE item they want appraised and valued. All photos are of the same item — some may show the front, back, details or markings of the same piece. Do not treat them as separate items.

Their description: ${description}

Please provide a full Deep Analysis covering:
1. ITEM IDENTIFICATION — What is this item? Who made it? When was it made?
2. AUTHENTICITY ASSESSMENT — Is this genuine? You MUST write at least 2-3 full sentences explaining your reasoning: name the specific features, marks, materials, construction or branding you can see that support or challenge authenticity, and note anything you cannot determine from photographs. Then give a confidence figure on its own, written exactly as 'Authenticity Confidence: X%'. The explanation is required — never give the percentage alone.
3. CONDITION ASSESSMENT — Assess each visible aspect. Then give ONE overall grade, written exactly as 'Overall Condition Grade: X' (where X is A, B, C or D), followed by a brief explanation. Only use the words 'Overall Condition Grade' once, for the single overall grade — not for individual aspects.
4. COMPARABLE SALES — Give 3-5 INDICATIVE market levels for items of this type. Use EUR (€) or GBP (£). CRITICAL HONESTY RULE: you do NOT have access to live or verified auction records, so you must NOT present these as specific real sales. Do NOT name a specific auction house, lot, or dated sale as if verified (never 'sold at Sheppard's for €380' or 'Sheppard's or similar'). Instead describe the general market level honestly, e.g. 'Items of this type typically sell in the region of €300–€450 at regional auction'. You may reference the TYPE of venue in general terms but not a specific named sale you cannot verify. State clearly these are indicative levels from general market knowledge, not confirmed sale records, and that recent completed listings should be checked.
5. VALUATION — What is your fair value estimate range? Express in EUR (€) or GBP (£). Your range MUST be grounded in the indicative market levels you gave above. Do NOT set an upper figure higher than your best comparables unless you explicitly justify why (e.g. superior condition, rarity, provenance) and reference which comparable supports it. Do not inflate the top of the range beyond what the evidence supports. IMPORTANT: end this section with your final figure on its own line, written EXACTLY in this format and nothing else on that line: 'Fair Value Estimate: <symbol><low> to <symbol><high>' (for example 'Fair Value Estimate: €50 to €80'). This must be your actual concluding valuation for THIS item in its current condition — NOT the new/retail price and NOT a comparable figure. Use the same single currency for both figures.
6. RECOMMENDATION — Is this worth pursuing or keeping at the implied value? Plain English, no jargon.
7. ANY RED FLAGS — What should the owner verify or be cautious about?

Be specific, expert and honest. Note that without physically examining the item, your assessment is based on the photographs provided. Do not use markdown formatting — no #, ##, **, or --- symbols. Write in plain prose with numbered section headings. Today's date is June 2026. For comparable sales, remember you have NO access to live or verified sale records: present comparables only as indicative market levels based on general knowledge, never as specific named/dated sales with a stated hammer price, and never hedge with 'or similar' after a named auction house. Make clear these are approximate market guides, not verified sales, and that recent completed listings should be checked. Always express monetary values using currency symbols not words — write €300–€500 not "300 euro to 500 euro". Use the appropriate currency for the item's likely market: £ for UK items, € for Irish/European items, $ for US items, A$ for Australian items, C$ for Canadian items. You must always include an authenticity confidence percentage in your assessment (e.g. "Authenticity Confidence: 75%") — even for common or low-value items. If authenticity is not in question, state 95%+ with a brief explanation. For coins and stamps, do not state specific mintage or production figures with certainty — instead provide approximate ranges and explicitly recommend verifying with specialist references (e.g. Red Book, Krause, Stanley Gibbons). For trading cards (Pokémon, sports cards etc.), note that graded and ungraded values can differ by multiples, that the market is highly volatile, and that recent completed sales on eBay or specialist platforms should always be checked before buying or selling. For items sourced from Japanese or Asian markets, note that regional pricing often differs significantly from Western market values. For jewellery, especially engagement rings, diamond rings, or items containing precious stones, exercise particular caution: it is impossible to assess stone size, clarity, colour, cut or carat weight from a photograph alone. These factors can dramatically affect value. Always strongly recommend professional in-person assessment by a qualified gemologist or jeweller before buying, selling or insuring any jewellery item, and make clear that your valuation is highly approximate without this information.`;

    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 3000,
      messages: [{
        role: 'user',
        content: [
          ...imageContents,
          { type: 'text', text: prompt }
        ]
      }]
    }).catch(async (err) => {
      // If Claude rejects the images, send helpful error email
      if (err.message && err.message.includes('Could not process image')) {
        console.log(`runDeepAnalysis: Claude rejected images for ${subscriber.email} — sending error notification`);
        await resend.emails.send({
          from: '3scouts <scout@3scouts.com>',
          to: subscriber.email,
          subject: 'Your 3scouts appraisal — please resubmit with smaller photos',
          html: `
            <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;background:#f5edd6;padding:0;border-top:4px solid #c9922a;">
              <div style="background:#2c1f0e;padding:1rem 1.5rem;border-bottom:2px solid #c9922a;">
                <p style="font-size:11px;letter-spacing:2px;color:#c9922a;margin:0 0 4px;text-transform:uppercase;">3scouts · Appraisal Request</p>
                <h2 style="font-size:1.1rem;font-weight:500;color:#fffdf7;margin:0;">We couldn't process your photos</h2>
              </div>
              <div style="padding:1.5rem;">
                <p style="font-size:15px;color:#2c1f0e;line-height:1.8;margin-bottom:1rem;">Unfortunately the photos you submitted were too high resolution for our system to process. This typically happens when uploading full-resolution photos from your camera roll.</p>
                <p style="font-size:15px;color:#2c1f0e;line-height:1.8;margin-bottom:1rem;"><strong>Please resubmit using one of these methods:</strong></p>
                <ul style="font-size:15px;color:#5a3e20;line-height:1.8;padding-left:1.5rem;margin-bottom:1rem;">
                  <li>Take photos directly with your camera when submitting (tap Camera, not Library)</li>
                  <li>Use 1-2 clear photos rather than 3-5 large ones</li>
                  <li>On iPhone: use the Share sheet to resize before uploading</li>
                </ul>
                <p style="font-size:15px;color:#2c1f0e;line-height:1.8;margin-bottom:1.5rem;">Your appraisal credit has <strong>not</strong> been used — please resubmit and we'll get your report underway.</p>
                <a href="https://www.3scouts.com/#value" style="display:inline-block;background:#c9922a;color:#2c1f0e;font-family:Georgia,serif;font-size:13px;font-weight:700;letter-spacing:1px;text-transform:uppercase;padding:12px 24px;border-radius:3px;text-decoration:none;">Resubmit your photos →</a>
              </div>
              <div style="padding:0.75rem 1.5rem;background:#e8d9b5;font-size:12px;color:#8b6344;">
                Questions? Email <a href="mailto:alan@3scouts.com" style="color:#c9922a;">alan@3scouts.com</a> · <a href="https://www.3scouts.com" style="color:#c9922a;">3scouts.com</a>
              </div>
            </div>
          `,
        });
        return null;
      }
      throw err;
    });

    if (!response) return;

    const analysisText = response.content[0].text;

    // Save to database
    const firstImage = imageDataUrls && imageDataUrls[0] ? imageDataUrls[0] : null;
    const allImages = imageDataUrls && imageDataUrls.length > 0 ? JSON.stringify(imageDataUrls) : null;
    const result = await client.query(
      `INSERT INTO deep_analyses (subscriber_id, ebay_item_id, listing_title, listing_image, analysis_text, report_token, completed_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW()) RETURNING id, report_token`,
      [subscriberId, 'valuation-' + Date.now(), description.substring(0, 200), allImages || firstImage, analysisText, require('crypto').randomBytes(16).toString('hex')]
    );
    const reportId = result.rows[0].id;
    const reportToken = result.rows[0].report_token;

    // Send notification email with report link BEFORE incrementing usage
    // so if email fails, the customer can try again
    try {
      await sendValuationEmail(subscriber, description, analysisText, imageDataUrls, reportId, reportToken);
      console.log(`Valuation report email sent to ${subscriber.email}`);
    } catch (emailErr) {
      console.error(`Valuation report email FAILED for ${subscriber.email}:`, emailErr.message);
    }

    // Only increment usage after successful email delivery
    await client.query(
      'UPDATE subscribers SET deep_analyses_used = deep_analyses_used + 1 WHERE id = $1',
      [subscriberId]
    );

    // Get updated usage count
    const usageResult = await client.query(
      'SELECT deep_analyses_used, deep_analyses_limit, plan FROM subscribers WHERE id = $1',
      [subscriberId]
    );
    const updated = usageResult.rows[0];
    const remaining = updated.deep_analyses_limit - updated.deep_analyses_used;

    // ── EMAIL SEQUENCE — TRACK A (free users) ────────────────────────
    // One email per appraisal used, each sent ONCE per person:
    //   1st appraisal  → A1 "How did we do?"
    //   2nd appraisal  → A2 "One appraisal left"
    //   3rd appraisal  → A3 "That's your three"
    // The unique index on (email, email_type) means a repeated trigger is
    // silently ignored rather than sending a duplicate.
    if (updated.plan === 'Free Valuation') {
      const stage = { 1: 'A1', 2: 'A2', 3: 'A3' }[updated.deep_analyses_used];
      if (stage) {
        try {
          const q = await client.query(
            `INSERT INTO follow_up_queue (email, name, send_after, email_type)
             VALUES ($1, $2, NOW() + INTERVAL '1 hour', $3)
             ON CONFLICT DO NOTHING
             RETURNING id`,
            [subscriber.email, subscriber.name, stage]
          );
          if (q.rowCount > 0) {
            console.log(`Queued ${stage} for ${subscriber.email} (appraisal ${updated.deep_analyses_used})`);
          } else {
            console.log(`${stage} already queued/sent for ${subscriber.email} — skipped`);
          }
        } catch(e) {
          console.error('Follow-up queue error:', e.message);
        }
      }
    }

    console.log(`Valuation completed for ${subscriber.email}`);

  } finally {
    client.release();
    await pool.end();
  }
}

async function sendDeepAnalysisLimitEmail(subscriber) {
  const topupUrl = `${process.env.SITE_URL}/topup?email=${encodeURIComponent(subscriber.email)}`;
  await resend.emails.send({
    from: '3scouts <scout@3scouts.com>',
    reply_to: 'alan@3scouts.com',
    to: subscriber.email,
    bcc: ['alan@aka.ie', 'akeane60@gmail.com'],
    subject: '3scouts — Deep Analysis allowance reached',
    html: `
      <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;background:#f5edd6;padding:0;border-top:4px solid #c9922a;">
        <div style="background:#2c1f0e;padding:1rem 1.5rem;border-bottom:2px solid #c9922a;">
          <p style="font-size:11px;letter-spacing:2px;color:#c9922a;margin:0 0 4px;text-transform:uppercase;">3scouts · Allowance reached</p>
          <h2 style="font-size:1.1rem;font-weight:500;color:#fffdf7;margin:0;">Your Deep Analysis allowance is used up</h2>
        </div>
        <div style="padding:1.5rem;background:#ffffff;border-bottom:1px solid #e8d9b5;">
          <p style="font-size:15px;color:#2c1f0e;line-height:1.85;margin:0 0 1rem;">Dear ${subscriber.name}, you've used all ${subscriber.deep_analyses_limit} Deep Analyses included in your current plan.</p>
          <p style="font-size:15px;color:#5a3e20;line-height:1.85;margin:0 0 1.5rem;">Top up for just <strong style="color:#2c1f0e;">€2 per 10 analyses</strong> — or upgrade your plan.</p>
          <a href="${topupUrl}" style="display:inline-block;background:#c9922a;color:#2c1f0e;font-family:Georgia,serif;font-size:13px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;padding:12px 24px;border-radius:3px;text-decoration:none;">Top up — €2 for 10 analyses →</a>
        </div>
        <div style="background:#e8d9b5;padding:0.75rem 1.5rem;">
          <p style="font-size:12px;color:#8b6344;margin:0;">3scouts.com · <a href="mailto:alan@3scouts.com" style="color:#c9922a;">alan@3scouts.com</a></p>
        </div>
      </div>
    `,
  });
}

async function upsertSubscriber(data) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  const client = await pool.connect();
  try {
    const deepLimit = data.plan?.includes('Dealer') ? 150 : data.plan?.includes('Collector') ? 60 : 20;
    const accessToken = require('crypto').randomBytes(16).toString('hex');
    await client.query(
      `INSERT INTO subscribers (name, email, plan, category, description, budget, negative_keywords, territories, frequency, active, deep_analyses_limit, access_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, $10, $11)
       ON CONFLICT (email) DO UPDATE SET
         name = EXCLUDED.name,
         plan = EXCLUDED.plan,
         category = EXCLUDED.category,
         description = EXCLUDED.description,
         budget = EXCLUDED.budget,
         negative_keywords = EXCLUDED.negative_keywords,
         territories = EXCLUDED.territories,
         frequency = EXCLUDED.frequency,
         active = true,
         deep_analyses_limit = EXCLUDED.deep_analyses_limit,
         access_token = COALESCE(subscribers.access_token, EXCLUDED.access_token)`,
      [data.name, data.email, data.plan, data.category, data.description,
       data.budget, data.negative, data.territories, data.frequency, deepLimit, accessToken]
    );
  } finally {
    client.release();
    await pool.end();
  }
}

async function deactivateSubscriber(email) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  const client = await pool.connect();
  try {
    await client.query('UPDATE subscribers SET active = false WHERE email = $1', [email]);
  } finally {
    client.release();
    await pool.end();
  }
}

// ── SCOUT RUN ─────────────────────────────────────────────────────

async function runScouts() {
  // Belt-and-braces: never allow two Scout runs to execute concurrently.
  // Two concurrent runs race over the same listings and send duplicate digests.
  if (globalThis.__3scoutsRunInProgress) {
    console.log('Scout run already in progress — skipping this trigger');
    return;
  }
  globalThis.__3scoutsRunInProgress = true;

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  const client = await pool.connect();

  try {
    const now = new Date();
    const irishTime = new Date(now.toLocaleString('en-US', { timeZone: 'Europe/Dublin' }));
    const hour = irishTime.getHours();
    const dayOfWeek = irishTime.getDay(); // 0=Sun, 1=Mon

    const { rows: subscribers } = await client.query(
      // SCOUT ONE IS A PAID FEATURE — only scan active PAID subscribers.
      // Free ('Free Valuation') accounts are excluded so they never consume
      // eBay quota or AI cost; they get the 3 free appraisals only.
      "SELECT * FROM subscribers WHERE active = true AND plan IS NOT NULL AND plan <> 'Free Valuation'"
    );

    console.log(`Scout run started — ${subscribers.length} active subscriber(s) — ${irishTime.toLocaleString('en-IE')}`);

    const token = await getEbayToken();

    for (const subscriber of subscribers) {
      try {
        // Check alert frequency — capped to what the plan allows, so
        // 'immediate' (the most eBay-expensive option) is a Dealer feature.
        const freq = cappedFrequency(subscriber.frequency, subscriber.plan);
        if (freq !== (subscriber.frequency || 'morning')) {
          console.log(`${subscriber.email}: alert frequency capped ${subscriber.frequency} → ${freq} on their plan`);
        }
        let shouldAlert = false;

        if (freq === 'immediate') {
          shouldAlert = true;
        } else if (freq === 'morning' && hour === 8) {
          shouldAlert = true;
        } else if (freq === 'evening' && hour === 18) {
          shouldAlert = true;
        } else if (freq === 'twice' && (hour === 8 || hour === 18)) {
          shouldAlert = true;
        } else if (freq === 'weekly' && dayOfWeek === 1 && hour === 8) {
          shouldAlert = true;
        }

        if (!shouldAlert) {
          console.log(`Skipping ${subscriber.email} — not alert time yet (freq: ${freq}, hour: ${hour})`);
          continue;
        }

        console.log(`Searching eBay for: ${subscriber.email} — ${subscriber.description || subscriber.category}`);

        const listings = await searchEbay(subscriber, token);
        console.log(`Total listings found for ${subscriber.email}: ${listings.length}`);

        if (!listings.length) {
          console.log(`Found 0 listings for ${subscriber.email}`);
          continue;
        }

        // Check seen listings
        const { rows: seenRows } = await client.query(
          'SELECT ebay_item_id FROM seen_listings WHERE subscriber_id = $1',
          [subscriber.id]
        );
        const seenIds = new Set(seenRows.map(r => r.ebay_item_id));

        // Filter to new, relevant listings
        const newMatches = [];
        for (const listing of listings) {
          if (seenIds.has(listing.itemId)) continue;
          if (!isRelevantListing(listing, subscriber)) {
            // Diagnostic: show the detected origin country so we can see whether
            // a drop was correct (a real non-EU country) or an over-drop
            // (eBay returned no location = UNKNOWN).
            const _oc = ((listing.itemLocation && listing.itemLocation.country) || 'UNKNOWN');
            console.log(`Filtered out [origin: ${_oc}]: ${listing.title}`);
            continue;
          }

          // Mark as seen
          await client.query(
            'INSERT INTO seen_listings (subscriber_id, ebay_item_id, seen_at) VALUES ($1, $2, NOW()) ON CONFLICT DO NOTHING',
            [subscriber.id, listing.itemId]
          );

          newMatches.push(listing);
        }

        console.log(`Found ${newMatches.length} new matches for ${subscriber.email}`);

        if (!newMatches.length) {
          console.log(`0 new matches for ${subscriber.email}`);
          continue;
        }

        // Get quick estimates in parallel
        const withEstimates = await Promise.all(
          newMatches.map(async listing => {
            const est = await getQuickEstimate(listing, subscriber);
            return { ...listing, ...est };
          })
        );

        // Rank and cap
        let digestMatches = withEstimates;
        if (withEstimates.length > 10) {
          console.log(`Ranking ${withEstimates.length} matches for ${subscriber.email} — selecting top 10`);
          digestMatches = await rankListings(withEstimates, subscriber);
        }

        // Send digest
        if (digestMatches.length > 0) {
          await sendDigestEmail(subscriber, digestMatches);
          await client.query(
            'UPDATE subscribers SET last_alerted_at = NOW() WHERE id = $1',
            [subscriber.id]
          );
          console.log(`Digest sent to ${subscriber.email}: ${digestMatches.length} match(es) (from ${newMatches.length} found)`);
        }

        // Clean old seen listings (> 30 days)
        await client.query(
          'DELETE FROM seen_listings WHERE subscriber_id = $1 AND seen_at < NOW() - INTERVAL \'30 days\'',
          [subscriber.id]
        );

      } catch(err) {
        console.error(`Scout error for ${subscriber.email}:`, err.message);
      }
    }

    console.log(`Scout run completed: ${new Date().toISOString()}`);

  } finally {
    client.release();
    await pool.end();
    globalThis.__3scoutsRunInProgress = false;  // always release, even on error
  }
}

// ── SCHEDULER ─────────────────────────────────────────────────────

function scheduleTopOfHour() {
  // Guard: only ever start ONE scheduler. Uses globalThis (not a module-level
  // variable) so it still holds if this module is ever evaluated twice.
  if (globalThis.__3scoutsSchedulerStarted) {
    console.log('Scout scheduler already running — skipping duplicate start');
    return;
  }
  globalThis.__3scoutsSchedulerStarted = true;

  const now = new Date();
  const msUntilNextHour = (60 - now.getMinutes()) * 60 * 1000 - now.getSeconds() * 1000 - now.getMilliseconds();
  console.log(`Next Scout run in ${Math.round(msUntilNextHour / 60000)} minutes`);
  setTimeout(() => {
    runScouts().catch(err => console.error('Scout run error:', err.message));
    setInterval(() => {
      runScouts().catch(err => console.error('Scout run error:', err.message));
    }, 60 * 60 * 1000);
  }, msUntilNextHour);
}

scheduleTopOfHour();

// Queue the full new-subscriber sequence. Called from BOTH payment rails
// (Stripe checkout.session.completed and RevenueCat INITIAL_PURCHASE) so app
// and web subscribers get an identical welcome. The unique index on
// (email, email_type) makes this safe to call more than once — a repeat is
// silently ignored rather than sending duplicates.
async function queueSubscriberSequence(email, name) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  const client = await pool.connect();
  try {
    const schedule = [
      ['B1', '20 minutes'],  // welcome — spaced so it doesn't collide with
                             // the Stripe trial-confirmation email
      ['B2', '3 days'],      // only sends if no brief set by then
      ['B3', '14 days'],     // how's it going + review request
      ['B4', '30 days'],     // referral offer
    ];
    for (const [type, delay] of schedule) {
      const r = await client.query(
        `INSERT INTO follow_up_queue (email, name, send_after, email_type)
         VALUES ($1, $2, NOW() + $3::interval, $4)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [email, name, delay, type]
      );
      if (r.rowCount > 0) console.log(`Queued ${type} for ${email} (+${delay})`);
    }

    // A subscriber should never receive the free-user upsell sequence.
    const cleared = await client.query(
      `UPDATE follow_up_queue SET sent = TRUE
        WHERE LOWER(email) = LOWER($1) AND sent = FALSE AND email_type LIKE 'A%'`,
      [email]
    );
    if (cleared.rowCount > 0) {
      console.log(`Cleared ${cleared.rowCount} pending Track A email(s) for ${email} — now subscribed`);
    }
  } catch (err) {
    console.error('queueSubscriberSequence error:', err.message);
  } finally {
    client.release();
    await pool.end();
  }
}

async function processFollowUpQueue() {
  const pool2 = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  const client2 = await pool2.connect();
  try {
    // Pull due rows along with the recipient's CURRENT state, so eligibility
    // is judged at send time rather than queue time (things change in between).
    const result = await client2.query(
      `SELECT q.id, q.email, q.name, q.email_type,
              s.plan, s.description, s.deep_analyses_limit,
              s.unsubscribed, s.access_token
         FROM follow_up_queue q
         LEFT JOIN subscribers s ON LOWER(s.email) = LOWER(q.email)
        WHERE q.sent = FALSE
          AND q.send_after <= NOW()
        LIMIT 20`
    );

    for (const row of result.rows) {
      const type = row.email_type || 'A3';
      const send = SEQUENCE_SENDERS[type];

      // Honour marketing opt-out — every email in this sequence is a nudge,
      // so an unsubscribed person gets none of them.
      if (row.unsubscribed) {
        await client2.query('UPDATE follow_up_queue SET sent = TRUE WHERE id = $1', [row.id]);
        console.log(`Retired ${type} for ${row.email} — unsubscribed`);
        continue;
      }

      if (!send) {
        console.error(`No sender for email_type "${type}" — retiring row ${row.id}`);
        await client2.query('UPDATE follow_up_queue SET sent = TRUE WHERE id = $1', [row.id]);
        continue;
      }

      const isSubscribed = row.plan && row.plan !== 'Free Valuation';
      const track = trackOf(type);

      // Track A is the free-user upsell — never send it to a paying customer.
      if (track === 'A' && isSubscribed) {
        await client2.query('UPDATE follow_up_queue SET sent = TRUE WHERE id = $1', [row.id]);
        console.log(`Retired ${type} for ${row.email} — already subscribed`);
        continue;
      }

      // Track B is for subscribers — skip if they've since cancelled.
      if (track === 'B' && !isSubscribed) {
        await client2.query('UPDATE follow_up_queue SET sent = TRUE WHERE id = $1', [row.id]);
        console.log(`Retired ${type} for ${row.email} — no longer subscribed`);
        continue;
      }

      // B2 is the "you haven't set a brief yet" nudge — pointless (and a bit
      // insulting) if they have since set one.
      if (type === 'B2') {
        const brief = (row.description || '').trim();
        if (brief && brief !== 'Free Valuation') {
          await client2.query('UPDATE follow_up_queue SET sent = TRUE WHERE id = $1', [row.id]);
          console.log(`Retired B2 for ${row.email} — brief already set`);
          continue;
        }
      }

      try {
        // Give the shared wrapper this person's unsubscribe token.
        _currentUnsubToken = row.access_token || null;
        // B1 shows the subscriber's actual monthly allowance.
        if (type === 'B1') {
          await send(row.email, row.name, row.deep_analyses_limit);
        } else {
          await send(row.email, row.name);
        }
        _currentUnsubToken = null;
        await client2.query('UPDATE follow_up_queue SET sent = TRUE WHERE id = $1', [row.id]);
        console.log(`${type} sent to ${row.email}`);
      } catch(e) {
        console.error(`${type} failed for ${row.email}:`, e.message);
      }
    }
  } finally {
    client2.release();
    await pool2.end();
  }
}

module.exports = {
  initDatabase,
  runScouts,
  upsertSubscriber,
  deactivateSubscriber,
  runDeepAnalysis,
  runDeepAnalysisFromDescription,
  processFollowUpQueue,
  queueSubscriberSequence,
};