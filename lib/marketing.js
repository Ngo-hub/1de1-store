import Anthropic from '@anthropic-ai/sdk';
import { kv } from '@vercel/kv';
import { put } from '@vercel/blob';
import { createHmac, randomUUID } from 'crypto';

import { getSalesSummary, getRecentOrders, findProductImage, listActiveDiscountCodes } from './shopify.js';

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const META_API = 'https://graph.facebook.com/v20.0';

// AI daily spend cap (USD). Override with env AI_DAILY_CAP. If a generation
// would push cumulative spend past this, we ask in Telegram before running.
function dailyCap() {
  return parseFloat(process.env.AI_DAILY_CAP || '5') || 5;
}

// Image-to-video model picks. Prefer Higgsfield (image-to-video, premium),
// fall back to Replicate top-tier. Both overridable via env.
const HIGGSFIELD_MODEL   = process.env.HIGGSFIELD_MODEL || 'soul-id';     // premium image-to-video
const REPLICATE_I2V_MODEL = process.env.REPLICATE_I2V_MODEL || 'kwaivgi/kling-v2.5-turbo-pro';  // premium i2v

// Telegram's getFile endpoint only works for files up to 20 MB — larger
// uploads must come as a URL (e.g. a public Drive share).
const TELEGRAM_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}
function pieceId() {
  return 'p_' + randomUUID().slice(0, 8);
}
function ideaId() {
  return 'i_' + randomUUID().slice(0, 8);
}

// ─────────────────────────────────────────────────────────────────────────────
// Spend tracking
// ─────────────────────────────────────────────────────────────────────────────

async function getSpendState(estimated) {
  const cap = dailyCap();
  const key = `marketing:spend:${todayKey()}`;
  const current = parseFloat((await kv.get(key)) || '0');
  return {
    cap,
    current,
    projected: current + estimated,
    withinCap: (current + estimated) <= cap,
  };
}

async function recordSpend(amount) {
  const key = `marketing:spend:${todayKey()}`;
  const current = parseFloat((await kv.get(key)) || '0');
  await kv.set(key, (current + amount).toFixed(4), { ex: 60 * 60 * 24 * 7 });
}

// Ask the operator in Telegram to approve an over-cap spend. Stashes a
// pending request in KV keyed by overrideId — the webhook calls
// finalizeCapOverride(overrideId, allow) when they tap YES/NO.
async function requestCapOverride(idea, estimated) {
  const { cap, current } = await getSpendState(estimated);
  const overrideId = 'cap_' + randomUUID().slice(0, 8);
  await kv.set(`marketing:cap:${overrideId}`, { idea_id: idea.id, estimated, _ts: Date.now() },
    { ex: 60 * 60 * 24 });
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (token && chatId) {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text:
`💸 *Cap override needed*

Generating this piece will cost ~\\$${estimated.toFixed(2)}.
Spent so far today: \\$${current.toFixed(2)}
Daily cap: \\$${cap.toFixed(2)}

Idea: _${escMd(idea.concept?.slice(0, 160) || '')}_

Approve the overrun once, or skip?`,
        parse_mode: 'MarkdownV2',
        reply_markup: {
          inline_keyboard: [[
            { text: '✅ Approve overrun', callback_data: `cap:${overrideId}:yes` },
            { text: '⛔ Skip',             callback_data: `cap:${overrideId}:no`  },
          ]],
        },
      }),
    }).catch(() => {});
  }
  return overrideId;
}

export async function finalizeCapOverride(overrideId, allow) {
  const req = await kv.get(`marketing:cap:${overrideId}`);
  if (!req) return null;
  await kv.del(`marketing:cap:${overrideId}`);
  if (!allow) return { allowed: false, idea_id: req.idea_id };
  return { allowed: true, idea_id: req.idea_id };
}

// ─────────────────────────────────────────────────────────────────────────────
// Instagram / Facebook stats for OUR brand
// ─────────────────────────────────────────────────────────────────────────────

async function getIgAccountId() {
  const data = await metaGet(
    `${META_API}/me/accounts?fields=instagram_business_account&access_token=${process.env.META_ACCESS_TOKEN}`
  );
  for (const page of data.data || []) {
    if (page.instagram_business_account?.id) return page.instagram_business_account.id;
  }
  throw new Error('No Instagram business account linked to this Facebook page');
}

async function metaGet(url) {
  const res = await fetch(url);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Meta API ${res.status}: ${JSON.stringify(err)}`);
  }
  return res.json();
}

async function getOurRecentIgPosts(igUserId, limit = 10) {
  const url = `${META_API}/${igUserId}/media?fields=id,caption,media_type,timestamp,permalink,like_count,comments_count&limit=${limit}&access_token=${process.env.META_ACCESS_TOKEN}`;
  const data = await metaGet(url);
  return data.data || [];
}

// ─────────────────────────────────────────────────────────────────────────────
// Shopify snapshot (for Claude's brief)
// ─────────────────────────────────────────────────────────────────────────────

// Count distinct ORDERS (not units) per product variant from recent orders.
// Items look like: "Reflection Sweatpants - Black / S x1, Piped Fleece ... x1"
function countProductOrders(recentOrders) {
  const counts = {};
  for (const o of recentOrders || []) {
    const items = (o.items || '').split(',').map(s => s.trim()).filter(Boolean);
    const seenThisOrder = new Set();
    for (const raw of items) {
      const base = raw.replace(/\s*x\d+\s*$/, '').trim();
      if (!base || seenThisOrder.has(base)) continue;
      seenThisOrder.add(base);
      counts[base] = (counts[base] || 0) + 1;
    }
  }
  return counts;
}

function recentOrdersForProduct(productName, counts) {
  if (!productName) return 0;
  if (counts[productName] != null) return counts[productName];
  // Try base-name match (e.g. "Reflection Sweatpants" against "Reflection Sweatpants - Black / S")
  const baseName = productName.split(' - ')[0].trim().toLowerCase();
  if (!baseName) return 0;
  let total = 0;
  for (const [k, v] of Object.entries(counts)) {
    const kBase = k.split(' - ')[0].trim().toLowerCase();
    if (kBase === baseName) total += v;
  }
  return total;
}

async function getOurShopSnapshot() {
  const [sales7d, recent] = await Promise.all([
    getSalesSummary('7d').catch(() => null),
    getRecentOrders().catch(() => []),
  ]);
  const product_order_counts = countProductOrders(recent);
  return {
    revenue_7d: sales7d?.revenue ?? null,
    orders_7d: sales7d?.orders ?? null,
    aov_7d: sales7d?.aov ?? null,
    recent_products: [...new Set(
      (recent || []).flatMap(o => (o.items || '').split(',').map(s => s.trim()).filter(Boolean))
    )].slice(0, 10),
    product_order_counts,
    _recent_orders: recent || [],
  };
}

// Extract the first valid JSON object from a possibly-noisy text blob.
// Handles: pure JSON, ```json fenced JSON, or JSON with surrounding prose.
function extractJson(text) {
  if (!text) return null;
  // Strip ```json fences if present.
  const fence = text.match(/```(?:json)?\s*([\s\S]+?)```/);
  if (fence) {
    try { return JSON.parse(fence[1]); } catch {}
  }
  // Walk for a balanced {...} that parses.
  const first = text.indexOf('{');
  if (first < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = first; i < text.length; i++) {
    const c = text[i];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        const candidate = text.slice(first, i + 1);
        try { return JSON.parse(candidate); } catch { return null; }
      }
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// RESEARCH — Claude Sonnet 4.6 with web search
// ─────────────────────────────────────────────────────────────────────────────

// Fixed content-type enum. Rotate: never two in a row, texture ≤ 1 in 5, and
// the three ideas in one day must be three distinct types.
const CONTENT_TYPES = ['entertainment_hook', 'story_world', 'editorial', 'promo', 'texture'];
const CONTENT_TYPE_GUIDES = {
  entertainment_hook: 'Entertainment-first hook like @wantsandneedsbrand_. Pattern interrupt / fake-out / trend, product revealed after ~3s. Clever, never slapstick.',
  story_world:        'Story / world-building like Broken Planet — ties back to our "one of one" message and the collage "A Moment in Time". Quiet, cinematic, aspirational.',
  editorial:          'Editorial photo shoot of our REAL products — magazine-style stills, considered styling, no gimmick.',
  promo:              'Promotional graphic for a REAL active Shopify discount code (listed below). Clear, elegant, no urgency screaming.',
  texture:            'Product detail / texture close-up. Max 1 in 5 ideas — only use if we have not shipped a texture piece recently.',
};

function researchSystem(withSearch, { allowedTypes, discountCodes, recentTypes }) {
  const sourceLine = withSearch
    ? `Use the web_search tool. Prioritise these sources in order:
   1. TikTok Creative Center (site:ads.tiktok.com/business/creativecenter) — top performing apparel ads, trending hashtags, trending sounds.
   2. Meta Ad Library (facebook.com/ads/library) — long-running ads from comparable brands (these convert — they wouldn't still be running otherwise).
   3. Public Reel/TikTok posts from the comparable brands below.
Only put a URL in example_link if the URL came directly from a web_search result you actually saw. If the URL is a profile or Ad Library search page (not a specific post), that's fine — label it honestly.`
    : `You are working from training-data knowledge only — the web_search tool is NOT available. Do NOT emit <function_calls> or tool-use XML.`;

  const urlRule = `
CRITICAL — SOURCE URL RULE:
- NEVER construct, guess, interpolate, or invent Instagram/TikTok/YouTube post URLs. They are not predictable. A fake URL destroys trust.
- Only put a real URL in \`example_link\` if it came directly from a web_search tool result you actually saw${withSearch ? '' : ' — which means in this run, example_link MUST be an empty string'}.
- Instead of a fake post URL, always provide \`brand_handle\` — the brand's Instagram handle without the @ (e.g. "colebuxton"). The system will link the profile.
- If you have no real example at all and no confident brand_handle, leave both empty — do NOT fabricate.`;

  const typeRules = `
CONTENT-TYPE ROTATION (hard rules):
- Pick each idea's \`content_type\` from: ${allowedTypes.map(t => `"${t}"`).join(', ')}.
- The three ideas in this run MUST be three DIFFERENT content_types.
- Content-type cheat-sheet:
${Object.entries(CONTENT_TYPE_GUIDES).filter(([k]) => allowedTypes.includes(k)).map(([k, v]) => `   • ${k}: ${v}`).join('\n')}
- Recently-used types (do not lead the rotation with these): ${recentTypes.length ? recentTypes.join(', ') : 'none yet'}
- If "promo" is in the allowed list, you MAY emit one promo idea — but only if you can tie it to one of these REAL active Shopify discount codes: ${discountCodes.length ? discountCodes.map(c => `"${c.code}" (${c.title || 'discount'})`).join(', ') : 'NO ACTIVE CODES — skip promo for now'}. Put the exact code string in a top-level field \`discount_code\` on that idea.`;

  const thinkingLine = withSearch
    ? 'Do all your thinking during tool_use rounds.'
    : 'Skip preamble, go straight to the JSON.';

  return `You are the daily Marketing Research analyst for 1DE1 Clothing, a luxury streetwear brand.

The current collection is "A Moment in Time" with the message "everyone is one of one" — quiet luxury, elevated basics, no loud graphics or bold logos, timeless silhouettes.

Your job today is to (a) identify content formats that are converting right now for comparable brands, and (b) translate that into 3 concrete IDEAS for pieces we could ship this week. For each idea, the operator will choose whether to shoot it themselves or have an AI generate it — so write each idea so it works in either path.

Comparable brands: Wants & Needs (entertainment hooks), Broken Planet (world-building), Zara, COS, Fear of God Essentials, Entire Studios, Cole Buxton, Represent, Aimé Leon Dore, Comfrt, Alo.

${sourceLine}
${urlRule}
${typeRules}

PRODUCT-PERFORMANCE RULE: Do NOT claim in the concept text that a specific product is "converting", "popular", "selling well", or similar — the system will attach REAL Shopify order counts to each card. Focus the concept on the visual idea.

YOUR FINAL MESSAGE TO THE USER MUST BE EXACTLY ONE JSON OBJECT AND NOTHING ELSE. No preamble, no markdown fences, no commentary — just one JSON object that starts with { and ends with }. ${thinkingLine} Schema:

{
  "formats": [
    {
      "name": "short label",
      "why_it_works": "1-2 sentences",
      "example_link": "ONLY a real URL from a web_search citation — else empty string",
      "source_note": "1 line summarising what you found at that URL (or 'no citation' if example_link is empty)",
      "brand_name": "proper display name",
      "brand_handle": "IG handle without @"
    }
  ],
  "searches_i_ran": ["the exact query strings you used in web_search — empty array if you had no tool"],
  "brief_for_today": "2-3 sentence summary",
  "ideas": [
    {
      "content_type": "one of: ${allowedTypes.join(' | ')}",
      "concept": "specific concrete piece (2-3 sentences) — must reference a specific product. No performance claims.",
      "product_name": "exact product title from our catalog",
      "why_it_works": "1 sentence tying it to the research",
      "example_link": "ONLY a real URL from a web_search citation — else empty string",
      "source_note": "1 line summarising the specific finding this idea is based on (or 'Jarvis's take — no direct citation')",
      "brand_name": "proper display name",
      "brand_handle": "IG handle without @",
      "hook": "the first 1-2 seconds, verbatim",
      "caption_draft": "IG caption in our voice — English with occasional Spanish/Spanglish, understated, no emoji walls. 1-3 lines.",
      "hashtags": ["#..."],
      "video_prompt": "image-to-video prompt — 9:16, 5-8s, cinematic, no text overlays. Garment comes as a reference image.",
      "suggested_path": "shoot | jarvis",
      "discount_code": "only for content_type='promo', else empty"
    }
  ]
}

Return exactly 3 formats and exactly 3 ideas. Each idea's product_name must be a real product from our catalog data below.`;
}

// Pick today's 3 content types given the rolling history.
// Rules: never two in a row (so exclude the most-recent type as a lead),
// texture must be ≤ 1 in the last 5 slots across days.
function pickAllowedTypes(recentTypes, hasActiveDiscounts) {
  const last = recentTypes[0] || null;
  const textureInLast5 = recentTypes.slice(0, 5).filter(t => t === 'texture').length;
  const allowed = CONTENT_TYPES.filter(t => {
    if (t === 'texture' && textureInLast5 >= 1) return false;
    if (t === 'promo' && !hasActiveDiscounts) return false;
    return true;
  });
  // Always offer at least 3 types; if the recent-type exclusion collapses the
  // list under 3, re-include it last (Claude still has to pick 3 distinct).
  if (allowed.length < 3 && last && !allowed.includes(last)) allowed.push(last);
  return allowed;
}

async function getRecentTypes() {
  const list = (await kv.get('marketing:recent_types')) || [];
  return Array.isArray(list) ? list : [];
}

async function pushRecentTypes(types) {
  const existing = await getRecentTypes();
  const next = [...types, ...existing].slice(0, 15); // keep a bit more than 5 for inspection
  await kv.set('marketing:recent_types', next, { ex: 60 * 60 * 24 * 60 });
}

// Pull every URL Claude actually saw from web_search results + any citations
// attached to the text output. These are the ONLY URLs we trust from the model.
function extractCitations(content) {
  const urls = new Set();
  for (const block of content || []) {
    if (!block) continue;
    if (block.type === 'text' && Array.isArray(block.citations)) {
      for (const c of block.citations) if (c?.url) urls.add(c.url);
    }
    if (block.type === 'web_search_tool_result') {
      const results = Array.isArray(block.content) ? block.content : [];
      for (const r of results) if (r?.url) urls.add(r.url);
    }
  }
  return urls;
}

// Build a Meta Ad Library search URL for a brand. If the user later gets a
// Meta token with ads_archive access, we can swap this for a specific ad URL.
function adLibraryUrl(brandName) {
  if (!brandName) return null;
  const q = encodeURIComponent(String(brandName).trim()).slice(0, 200);
  if (!q) return null;
  return `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=${q}`;
}

// Resolve the source we actually display on the idea card.
// Trust order: (1) URL confirmed in citations → use it (verified: true);
// (2) non-IG/TikTok/YT URL that passes HEAD → use it (verified: false);
// (3) brand_handle → link brand's IG profile (verified: false, "Jarvis's take" badge);
// (4) nothing real → "No direct example found".
// Always also compute an Ad Library search URL from brand_name so the operator
// can watch the brand's live ads directly, not a fabricated post.
async function resolveSource(raw, citations) {
  const link = typeof raw?.example_link === 'string' ? raw.example_link.trim() : '';
  const brandName = typeof raw?.brand_name === 'string' ? raw.brand_name.trim() : '';
  const handle = typeof raw?.brand_handle === 'string'
    ? raw.brand_handle.replace(/^@+/, '').trim().replace(/[^a-zA-Z0-9._]/g, '')
    : '';
  const adlib = adLibraryUrl(brandName) || (handle ? adLibraryUrl(handle) : null);

  if (link && citations.has(link)) {
    return { label: 'Source', url: link, verified: true, brandName, adlib };
  }
  const isUnverifiablePost = /(?:^https?:\/\/)(?:www\.)?(?:instagram\.com\/(?:p|reel|tv)\/|tiktok\.com\/@[^\/]+\/video\/|(?:m\.)?youtube\.com\/(?:shorts|watch)|youtu\.be\/)/i.test(link);
  if (link && !isUnverifiablePost) {
    try {
      const r = await fetch(link, {
        method: 'HEAD',
        redirect: 'follow',
        signal: AbortSignal.timeout(4000),
      });
      if (r.ok) return { label: 'Source', url: link, verified: false, brandName, adlib };
    } catch { /* fall through */ }
  }
  if (adlib) {
    return {
      label: `Current ads — ${brandName || handle}`,
      url: adlib,
      verified: false,
      brandName,
      adlib,
    };
  }
  if (handle) {
    return {
      label: `Inspiration: @${handle}`,
      url: `https://www.instagram.com/${handle}/`,
      verified: false,
      brandName,
      adlib: null,
    };
  }
  return {
    label: 'No direct example found — based on general trend',
    url: null,
    verified: false,
    brandName,
    adlib: null,
  };
}

// Extract the queries Claude used in web_search and the list of
// {title, url} results it was shown, so we can show our work on the report.
function extractSearchMeta(content) {
  const queries = [];
  const results = []; // { url, title, source_type }
  for (const block of content || []) {
    if (!block) continue;
    if (block.type === 'server_tool_use' && block.name === 'web_search') {
      const q = block.input?.query;
      if (q) queries.push(String(q));
    }
    if (block.type === 'web_search_tool_result') {
      const items = Array.isArray(block.content) ? block.content : [];
      for (const it of items) {
        if (it?.url) results.push({ url: it.url, title: it.title || null });
      }
    }
    if (block.type === 'text' && Array.isArray(block.citations)) {
      for (const c of block.citations) {
        if (c?.url) results.push({ url: c.url, title: c.title || null });
      }
    }
  }
  return { queries, results };
}

// ─────────────────────────────────────────────────────────────────────────────
// CHAINED RESEARCH — Hobby plan caps each function at 60s, so we split
// research into 3 topic steps + 1 synthesis step. Each topic lets Claude
// run its own web_search budget; the synth step just reads the findings
// from KV and produces the idea cards without touching the web.
// ─────────────────────────────────────────────────────────────────────────────

// Full source catalogue. Each day we rotate through 3-4 of these buckets
// so research doesn't become repetitive and so we always have fresh angles.
const TOPIC_CATALOG = {
  tiktok_cc: {
    short: 'TikTok CC + trending apparel',
    brief: `TOPIC: TikTok Creative Center + trending apparel content.
Search for: top apparel ads on ads.tiktok.com/business/creativecenter, trending TikTok hashtags for streetwear / quiet-luxury, trending TikTok sounds used by apparel brands. Note which short-form formats are driving engagement right now.`,
  },
  meta_adlib: {
    short: 'Meta Ad Library (long-running ads)',
    brief: `TOPIC: Meta Ad Library — long-running = converting ads.
Search facebook.com/ads/library for ACTIVE ads from these brands and pull their format: Broken Planet, Cole Buxton, Entire Studios, Fear of God Essentials, COS, Represent. Long-running ads are the ones worth copying.`,
  },
  comparable_brands: {
    short: 'Comparable brand organic content',
    brief: `TOPIC: Comparable brands' recent organic posts.
Search public Reels / TikToks from: Aimé Leon Dore, Entire Studios, Represent, Cole Buxton, Wants & Needs, Broken Planet. What formats did they ship THIS week — editorials, hooks, world-building, texture?`,
  },
  fashion_press: {
    short: 'Fashion press (HS / Hypebeast / Vogue Business / BoF)',
    brief: `TOPIC: Fashion press trend reporting.
Search highsnobiety.com, hypebeast.com, voguebusiness.com, businessoffashion.com for the latest streetwear / quiet-luxury / "stealth wealth" / minimal fashion coverage. Favour pieces published in the last 30 days.`,
  },
  aesthetics: {
    short: 'Instagram + Pinterest aesthetics',
    brief: `TOPIC: Instagram & Pinterest aesthetic signals.
Search Pinterest trend reports + Instagram for current aesthetic moodboards and tags ("quiet luxury aesthetic", "stealth wealth moodboard", "monochrome streetwear"). What's visually dominating saved content right now?`,
  },
  youtube_shorts: {
    short: 'YouTube Shorts (apparel)',
    brief: `TOPIC: YouTube Shorts in the apparel / quiet-luxury space.
Search youtube.com/shorts and youtube.com for apparel hauls, outfit builders, styling Shorts with high view velocity. What formats are winning on Shorts right now?`,
  },
  reddit: {
    short: 'Reddit (r/streetwear, r/malefashion)',
    brief: `TOPIC: Reddit discussion.
Search reddit.com/r/streetwear and reddit.com/r/malefashion for recent threads about quiet luxury, panelling, elevated basics, and brands adjacent to 1DE1 (Cole Buxton, Entire Studios, COS, ALD). What's being debated or recommended this month?`,
  },
};

// "Core" buckets we always want at least one of so every batch has a
// conversion-signal source, not only aesthetic signal.
const CORE_TOPICS = ['meta_adlib', 'tiktok_cc'];

export function allTopicKeys() {
  return Object.keys(TOPIC_CATALOG);
}

// Pick + persist today's rotation; returns the 4 topic keys the chain
// should hit, in order. Safe to call multiple times a day — returns the
// already-picked list if one exists.
export async function chooseTodaysTopics() {
  const existing = await getTodaysTopics();
  if (existing && existing.length) return existing;
  const recent = await getRecentTopicPicks();
  const picks = pickTodaysTopics(recent);
  await kv.set(`marketing:todays_topics:${todayKey()}`, picks, { ex: 60 * 60 * 24 * 7 });
  await pushRecentTopicPicks(picks);
  return picks;
}

export async function getTopicsForToday() {
  return (await getTodaysTopics()) || [];
}

// Pick 4 buckets for today. Avoid buckets used in the recent 12-slot window
// (= about 3 days). Always include at least one CORE bucket.
function pickTodaysTopics(recentPicks) {
  const ALL = allTopicKeys();
  const recent = new Set(Array.isArray(recentPicks) ? recentPicks.slice(0, 12) : []);
  const fresh = ALL.filter(t => !recent.has(t));
  const pool = fresh.length >= 4 ? fresh : ALL; // if freshness collapses, open the pool
  // Shuffle the pool for variety.
  const shuffled = [...pool];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const picked = [];
  // 1. Seat a core bucket first if the pool has one; else force one.
  const core = shuffled.find(t => CORE_TOPICS.includes(t))
    || CORE_TOPICS[Math.floor(Math.random() * CORE_TOPICS.length)];
  picked.push(core);
  // 2. Fill the remaining 3 from the shuffled pool.
  for (const t of shuffled) {
    if (picked.length === 4) break;
    if (!picked.includes(t)) picked.push(t);
  }
  // 3. Last-resort pad from ALL (shouldn't trigger but guards against a
  //    tiny catalogue in the future).
  for (const t of ALL) {
    if (picked.length === 4) break;
    if (!picked.includes(t)) picked.push(t);
  }
  return picked.slice(0, 4);
}

async function getRecentTopicPicks() {
  const v = await kv.get('marketing:recent_topic_picks');
  return Array.isArray(v) ? v : [];
}

async function pushRecentTopicPicks(todays) {
  const existing = await getRecentTopicPicks();
  const next = [...todays, ...existing].slice(0, 24); // ~6 days of picks
  await kv.set('marketing:recent_topic_picks', next, { ex: 60 * 60 * 24 * 30 });
}

async function getTodaysTopics() {
  const v = await kv.get(`marketing:todays_topics:${todayKey()}`);
  return Array.isArray(v) ? v : null;
}

function topicSystem(topic) {
  const def = TOPIC_CATALOG[topic];
  const common = `You are a marketing research analyst for 1DE1 Clothing (luxury streetwear, "A Moment in Time", quiet-luxury, "everyone is one of one"). Your job is ONE focused research pass on a single topic. Use the web_search tool freely — budget: up to 3 searches. For every claim, ground it in a URL you actually saw.

CRITICAL: Do NOT invent URLs. Do NOT claim you searched something you didn't. If a search returned nothing useful, say so.

YOUR FINAL MESSAGE MUST BE EXACTLY ONE JSON OBJECT AND NOTHING ELSE. No preamble, no trailing text, no code fences.

Schema:
{
  "topic": "${topic}",
  "searches_run": ["the exact query strings you used"],
  "findings": [
    {
      "insight": "1-2 sentence takeaway — what actually works, in concrete terms",
      "source_url": "the URL this came from (must be one you really saw)",
      "source_title": "page/post title if available",
      "relevant_to": "which content types this maps to (entertainment_hook | story_world | editorial | promo | texture | brand_general)"
    }
  ],
  "takeaway": "1-paragraph plain-English summary of what we should steal for 1DE1"
}

Return at least 3 findings. If web_search returns nothing useful, return findings=[] and explain in takeaway.`;

  return `${common}

${def ? def.brief : `TOPIC: ${topic}`}`;
}

export async function runResearchTopic(topic) {
  if (!TOPIC_CATALOG[topic]) throw new Error('unknown research topic: ' + topic);

  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });
  const maxUses = parseInt(process.env.MARKETING_RESEARCH_MAX_USES || '3', 10) || 3;
  const request = {
    model: 'claude-sonnet-4-6',
    max_tokens: 2500,
    system: topicSystem(topic),
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: maxUses }],
    messages: [{ role: 'user', content: `Run your one research pass on topic "${topic}" now, then return the JSON.` }],
  };
  const result = await anthropic.messages.create(request, { signal: AbortSignal.timeout(55_000) });

  const text = (result.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
  const parsed = extractJson(text);
  const searchMeta = extractSearchMeta(result.content);
  const citations = extractCitations(result.content);

  const record = {
    topic,
    _date: todayKey(),
    _ts: Date.now(),
    _usage: result.usage,
    searches_claude_claims: parsed?.searches_run || [],
    searches_observed: searchMeta.queries,
    citations_observed: searchMeta.results.slice(0, 20),
    citations_count: citations.size,
    findings: Array.isArray(parsed?.findings) ? parsed.findings.slice(0, 8) : [],
    takeaway: parsed?.takeaway || null,
    raw_text_head: parsed ? null : text.slice(0, 500),
  };
  await kv.set(`marketing:research:topic:${topic}:${todayKey()}`, record, { ex: 60 * 60 * 24 * 30 });
  await recordSpend(0.08);
  console.log(`[marketing] research topic ${topic} done: ${record.findings.length} findings, ${citations.size} citations`);
  return record;
}

function synthSystem({ allowedTypes, discountCodes, recentTypes }) {
  const typeRules = `
CONTENT-TYPE ROTATION (hard rules):
- Pick each idea's \`content_type\` from: ${allowedTypes.map(t => `"${t}"`).join(', ')}.
- The three ideas MUST be three DIFFERENT content_types.
- Cheat-sheet:
${Object.entries(CONTENT_TYPE_GUIDES).filter(([k]) => allowedTypes.includes(k)).map(([k, v]) => `   • ${k}: ${v}`).join('\n')}
- Recently-used (don't lead with these): ${recentTypes.length ? recentTypes.join(', ') : 'none yet'}
- Promo requires a REAL active Shopify code: ${discountCodes.length ? discountCodes.map(c => `"${c.code}"`).join(', ') : 'NONE — skip promo'}. Put the exact code in \`discount_code\` on that idea.`;

  return `You are the Marketing Research Director for 1DE1 Clothing. Three analysts have just finished independent research passes (TikTok, Meta Ad Library, comparable brands). Below you'll receive their findings. Your job is to SYNTHESISE those into 3 concrete reel/post ideas we can ship this week, plus a short brief.

The current collection is "A Moment in Time" with the message "everyone is one of one" — quiet luxury, elevated basics.

GROUND RULE: Every claim must trace back to a finding you were given. Do NOT invent URLs, do NOT invent example posts, do NOT fabricate "proven" claims. If an idea is not backed by a specific finding, mark it as Jarvis's take in source_note.

${typeRules}

PRODUCT-PERFORMANCE RULE: Do NOT claim a product is converting/popular/selling — the system attaches real Shopify order counts automatically.

STAT RULE: If you quote a numeric claim from an article (view count, reach %, engagement rate), append " (per <publication>, unverified)" to that sentence.

OUTPUT FORMAT: Reply with EXACTLY ONE JSON OBJECT. No preamble. No code fences (no \`\`\`). No trailing commentary. The entire reply MUST start with { and end with }. Keep every string tight — 1-2 sentences max.

Schema:
{
  "brief_for_today": "2 short sentences",
  "ideas": [
    {
      "content_type": "one of: ${allowedTypes.join(' | ')}",
      "concept": "2 sentences max, references a real product",
      "product_name": "exact product title",
      "why_it_works": "1 sentence citing a specific finding",
      "example_link": "URL from the findings — else empty string",
      "source_note": "the finding, paraphrased in 1 short sentence",
      "brand_name": "proper name",
      "brand_handle": "IG handle without @",
      "hook": "1 sentence — verbatim opening 1-2 seconds",
      "shots": [
        { "n": 1, "label": "2-5 word description", "time": "0-2s", "wear": "product + styling", "where": "location", "lighting": "light quality" },
        { "n": 2, ... },
        { "n": 3, ... }
      ],
      "caption_draft": "1-3 lines in our voice, understated",
      "hashtags": ["#one", "#two", "#three", "#four", "#five"],
      "video_prompt": "1-2 sentences for i2v — camera, lighting, mood only",
      "suggested_path": "shoot | jarvis",
      "discount_code": "only when content_type=promo"
    }
  ]
}

Each idea MUST include EXACTLY 3 shots. Return EXACTLY 3 ideas.`;
}

// Enforce content-type rotation AFTER Claude returns, in code — because the
// prompt alone can't be trusted to always comply (texture leaks back in).
// Guarantees: each slot is from allowed, all 3 are distinct.
function enforceRotation(wantedTypes, allowedTypes) {
  const safeAllowed = allowedTypes.filter(t => CONTENT_TYPES.includes(t));
  const fallback = safeAllowed[0] || 'story_world';
  const picked = [];
  const used = new Set();
  // First pass: accept Claude's picks if valid and not already used.
  for (const w of wantedTypes) {
    if (safeAllowed.includes(w) && !used.has(w)) {
      picked.push(w);
      used.add(w);
    } else {
      picked.push(null);
    }
  }
  // Second pass: fill nulls with the next unused allowed type.
  const remainingPool = safeAllowed.filter(t => !used.has(t));
  for (let i = 0; i < picked.length; i++) {
    if (picked[i] !== null) continue;
    const next = remainingPool.shift() || fallback;
    picked[i] = next;
    used.add(next);
  }
  return picked;
}

export async function runResearchSynth() {
  const [igUserId, shopSnap, recentTypes, discountCodes, todaysTopics] = await Promise.all([
    getIgAccountId().catch(() => null),
    getOurShopSnapshot(),
    getRecentTypes(),
    listActiveDiscountCodes().catch(() => []),
    getTodaysTopics(),
  ]);

  // Default rotation if the topic-picker never ran (manual synth invocation).
  const topics = (todaysTopics && todaysTopics.length)
    ? todaysTopics
    : ['tiktok_cc', 'meta_adlib', 'comparable_brands'];

  const topicRecords = {};
  for (const t of topics) {
    topicRecords[t] = await kv.get(`marketing:research:topic:${t}:${todayKey()}`).catch(() => null);
  }

  const ourPosts = igUserId
    ? await getOurRecentIgPosts(igUserId, 10).catch(() => [])
    : [];
  const topPosts = ourPosts
    .map(p => ({ likes: p.like_count || 0, comments: p.comments_count || 0, type: p.media_type, cap: (p.caption || '').slice(0, 60) }))
    .sort((a, b) => (b.likes + b.comments) - (a.likes + a.comments))
    .slice(0, 5);

  const productLines = Object.entries(shopSnap.product_order_counts || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, n]) => `  - ${name} — ${n} recent order${n === 1 ? '' : 's'} (last 7d)`)
    .join('\n') || '  (no recent product orders)';

  // Cap each topic to its top 3 findings to keep the synth prompt lean —
  // with 4 topics we're already getting more total context than before.
  const topicDump = rec => {
    if (!rec || !Array.isArray(rec.findings) || !rec.findings.length) {
      return `(no usable findings)`;
    }
    return rec.findings.slice(0, 3).map((f, i) =>
      `  ${i + 1}. [${f.relevant_to || 'general'}] ${String(f.insight || '').slice(0, 240)}\n     → ${f.source_url || '(no URL)'}`.trim()
    ).join('\n');
  };

  const allCitations = new Set();
  for (const r of Object.values(topicRecords)) {
    if (!r) continue;
    for (const f of r.findings || []) if (f?.source_url) allCitations.add(f.source_url);
    for (const c of r.citations_observed || []) if (c?.url) allCitations.add(c.url);
  }

  const hasActiveDiscounts = discountCodes.length > 0;
  const allowedTypes = pickAllowedTypes(recentTypes, hasActiveDiscounts);

  const topicsBlock = topics.map(t => {
    const def = TOPIC_CATALOG[t];
    const label = def ? def.short : t;
    return `\n${label}:\n${topicDump(topicRecords[t])}`;
  }).join('\n');

  const userPrompt = `DATA SNAPSHOT:
Shopify 7d: revenue $${shopSnap.revenue_7d ?? '—'}, orders ${shopSnap.orders_7d ?? '—'}, AOV $${shopSnap.aov_7d ?? '—'}
Real product order counts (last 7d) — only truth:
${productLines}
Our top 5 recent IG posts by engagement: ${JSON.stringify(topPosts)}
Active Shopify discount codes: ${hasActiveDiscounts ? discountCodes.map(c => `${c.code} (${c.title || 'discount'})`).join(', ') : 'NONE'}

RESEARCH FINDINGS FROM TODAY'S ${topics.length} TOPIC PASSES:
${topicsBlock}

Synthesize into 3 ideas per the schema. Every product_name must appear in the order-counts list above. Every example_link must be a URL from the findings above.`;

  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });
  const result = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 3500,
    system: synthSystem({ allowedTypes, discountCodes, recentTypes }),
    messages: [{ role: 'user', content: userPrompt }],
  }, { signal: AbortSignal.timeout(58_000) });

  const text = (result.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
  const brief = extractJson(text);
  if (!brief) throw new Error('Synth did not return parseable JSON. Raw: ' + text.slice(0, 400));

  const counts = shopSnap.product_order_counts || {};

  const resolvedFormats = [];
  for (const raw of brief.formats || []) {
    const src = await resolveSource(raw, allCitations);
    resolvedFormats.push({
      name: raw.name,
      why_it_works: raw.why_it_works,
      source_url: src.url,
      source_label: src.label,
      source_verified: src.verified,
      source_note: raw.source_note || null,
    });
  }

  const rawIdeas = Array.isArray(brief.ideas) ? brief.ideas.slice(0, 3) : [];
  // Enforce 3 distinct, all-allowed content types in code — Claude ignored
  // the constraint in past runs.
  const correctedTypes = enforceRotation(rawIdeas.map(i => i.content_type), allowedTypes);
  const ideas = [];
  const pickedTypes = [];
  for (let i = 0; i < rawIdeas.length; i++) {
    const raw = rawIdeas[i];
    const src = await resolveSource(raw, allCitations);
    const orderCount = recentOrdersForProduct(raw.product_name, counts);
    const ctype = correctedTypes[i];
    pickedTypes.push(ctype);
    const shots = Array.isArray(raw.shots) ? raw.shots.slice(0, 5) : [];
    const idea = {
      ...raw,
      id: ideaId(),
      status: 'pending_choice',
      content_type: ctype,
      content_type_requested: raw.content_type || null,
      source_url: src.url,
      source_label: src.label,
      source_verified: src.verified,
      source_note: raw.source_note || null,
      brand_name: src.brandName || raw.brand_name || null,
      adlib_url: src.adlib || null,
      example_link_raw: raw.example_link || null,
      recent_order_count_7d: orderCount,
      shots,
      discount_code: ctype === 'promo' ? (raw.discount_code || null) : null,
      _ts: Date.now(),
    };
    delete idea.example_link;
    ideas.push(idea);
    await kv.set(`marketing:idea:${idea.id}`, idea, { ex: 60 * 60 * 24 * 30 });
    await kv.sadd('marketing:ideas:today', idea.id);
  }
  await pushRecentTypes(pickedTypes);

  const allQueries = [];
  const allResults = [];
  for (const r of Object.values(topicRecords)) {
    if (!r) continue;
    for (const q of r.searches_observed || r.searches_claude_claims || []) allQueries.push(`[${r.topic}] ${q}`);
    for (const c of r.citations_observed || []) allResults.push({ topic: r.topic, url: c.url, title: c.title });
  }

  const briefRecord = {
    formats: resolvedFormats,
    brief_for_today: brief.brief_for_today,
    idea_ids: ideas.map(i => i.id),
    search_meta: {
      used: true,
      chained: true,
      queries_observed: allQueries,
      results_observed: allResults.slice(0, 40),
    },
    topics: Object.fromEntries(topics.map(t => {
      const r = topicRecords[t];
      return [t, r
        ? { label: TOPIC_CATALOG[t]?.short || t, findings: r.findings?.length || 0, citations: r.citations_count || 0, takeaway: r.takeaway }
        : null];
    })),
    topics_ordered: topics,
    recent_types_before: recentTypes,
    picked_types: pickedTypes,
    allowed_types: allowedTypes,
    _ts: Date.now(),
    _date: todayKey(),
    _usage: result.usage,
    _citations_count: allCitations.size,
  };
  await kv.set(`marketing:brief:${todayKey()}`, briefRecord, { ex: 60 * 60 * 24 * 14 });
  await recordSpend(0.25);

  const report = buildResearchReport(briefRecord, ideas);
  await kv.set(`marketing:report:${todayKey()}`, { md: report, _ts: Date.now() }, { ex: 60 * 60 * 24 * 30 });

  return { brief: briefRecord, ideas, report };
}

export async function runResearch() {
  const [igUserId, shopSnap, recentTypes, discountCodes] = await Promise.all([
    getIgAccountId().catch(err => { console.warn('[marketing] no IG account:', err.message); return null; }),
    getOurShopSnapshot(),
    getRecentTypes(),
    listActiveDiscountCodes().catch(err => { console.warn('[marketing] discount codes fail:', err.message); return []; }),
  ]);

  const ourPosts = igUserId
    ? await getOurRecentIgPosts(igUserId, 10).catch(err => { console.warn('[marketing] IG posts fail:', err.message); return []; })
    : [];

  // Prior winners from 72h tracking (Phase 3 feeds this; empty for now).
  const priorWinners = (await kv.get(`marketing:winners`)) || [];

  const topPosts = ourPosts
    .map(p => ({ likes: p.like_count || 0, comments: p.comments_count || 0, type: p.media_type, cap: (p.caption || '').slice(0, 60) }))
    .sort((a, b) => (b.likes + b.comments) - (a.likes + a.comments))
    .slice(0, 5);

  // Real, grounded performance data so Claude doesn't need to speculate.
  const productLines = Object.entries(shopSnap.product_order_counts || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, n]) => `  - ${name} — ${n} recent order${n === 1 ? '' : 's'} (last 7d)`)
    .join('\n') || '  (no recent product orders)';

  const hasActiveDiscounts = discountCodes.length > 0;
  const allowedTypes = pickAllowedTypes(recentTypes, hasActiveDiscounts);

  const userPrompt = `DATA SNAPSHOT:
Shopify 7d: revenue $${shopSnap.revenue_7d ?? '—'}, orders ${shopSnap.orders_7d ?? '—'}, AOV $${shopSnap.aov_7d ?? '—'}
Real product order counts (last 7d) — DO NOT make up counts, these are the only true numbers:
${productLines}
Our top 5 recent IG posts by engagement: ${JSON.stringify(topPosts)}
Active Shopify discount codes right now: ${hasActiveDiscounts ? discountCodes.map(c => `${c.code} (${c.title || 'discount'})`).join(', ') : 'NONE'}
Prior winners: ${priorWinners.length ? JSON.stringify(priorWinners) : 'none yet'}

Return the JSON brief per the schema. Every product_name must appear in the list above.`;

  // Disable SDK auto-retries — they stack on top of our AbortSignal budget.
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });

  // Default: search ON so Claude can cite real URLs. Set
  // MARKETING_RESEARCH_SEARCH=off to disable (e.g. if latency is spiking).
  const useSearch = (process.env.MARKETING_RESEARCH_SEARCH || 'on') !== 'off';
  const request = {
    model: 'claude-sonnet-4-6',
    max_tokens: 3200,
    system: researchSystem(useSearch, { allowedTypes, discountCodes, recentTypes }),
    messages: [{ role: 'user', content: userPrompt }],
  };
  if (useSearch) {
    const maxUses = parseInt(process.env.MARKETING_RESEARCH_MAX_USES || '1', 10) || 1;
    request.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: maxUses }];
  }
  const result = await anthropic.messages.create(request, {
    signal: AbortSignal.timeout(58_000),
  });

  // Accept JSON with or without a code fence; grab the first {...} that
  // parses so stray commentary doesn't break us.
  const textBlocks = (result.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
  const brief = extractJson(textBlocks);
  if (!brief) throw new Error('Claude did not return parseable JSON. Raw: ' + textBlocks.slice(0, 500));

  // Grounded sources: the ONLY URLs we trust from Claude are ones it actually
  // saw in a web_search result. Everything else falls back to the Meta Ad
  // Library search page or a "no example found" label.
  const citations = extractCitations(result.content);
  const searchMeta = extractSearchMeta(result.content);
  const counts = shopSnap.product_order_counts || {};

  const resolvedFormats = [];
  for (const raw of brief.formats || []) {
    const src = await resolveSource(raw, citations);
    resolvedFormats.push({
      name: raw.name,
      why_it_works: raw.why_it_works,
      source_url: src.url,
      source_label: src.label,
      source_verified: src.verified,
      source_note: raw.source_note || null,
    });
  }

  const ideas = [];
  const pickedTypes = [];
  for (const raw of brief.ideas || []) {
    const src = await resolveSource(raw, citations);
    const orderCount = recentOrdersForProduct(raw.product_name, counts);
    const ctype = CONTENT_TYPES.includes(raw.content_type) ? raw.content_type : 'story_world';
    pickedTypes.push(ctype);
    const idea = {
      ...raw,
      id: ideaId(),
      status: 'pending_choice',
      content_type: ctype,
      source_url: src.url,
      source_label: src.label,
      source_verified: src.verified,
      source_note: raw.source_note || null,
      brand_name: src.brandName || raw.brand_name || null,
      adlib_url: src.adlib || null,
      example_link_raw: raw.example_link || null,
      recent_order_count_7d: orderCount,
      discount_code: ctype === 'promo' ? (raw.discount_code || null) : null,
      _ts: Date.now(),
    };
    delete idea.example_link;
    ideas.push(idea);
    await kv.set(`marketing:idea:${idea.id}`, idea, { ex: 60 * 60 * 24 * 30 });
    await kv.sadd('marketing:ideas:today', idea.id);
  }

  // Push picked types onto the rotation history (most-recent first).
  await pushRecentTypes(pickedTypes);

  const briefRecord = {
    formats: resolvedFormats,
    brief_for_today: brief.brief_for_today,
    idea_ids: ideas.map(i => i.id),
    search_meta: {
      used: useSearch,
      queries_claude_claims: Array.isArray(brief.searches_i_ran) ? brief.searches_i_ran : [],
      queries_observed: searchMeta.queries,
      results_observed: searchMeta.results.slice(0, 40),
    },
    recent_types_before: recentTypes,
    picked_types: pickedTypes,
    allowed_types: allowedTypes,
    _ts: Date.now(),
    _date: todayKey(),
    _usage: result.usage,
    _citations_count: citations.size,
  };
  await kv.set(`marketing:brief:${todayKey()}`, briefRecord, { ex: 60 * 60 * 24 * 14 });
  await recordSpend(0.30);

  // Build and persist the research report. We don't send Telegram here —
  // sendIdeaCards does that so research can be chained async-safely.
  const report = buildResearchReport(briefRecord, ideas);
  await kv.set(`marketing:report:${todayKey()}`, { md: report, _ts: Date.now() }, { ex: 60 * 60 * 24 * 30 });

  console.log(`[marketing] research done, formats=${brief.formats?.length} ideas=${ideas.length} types=${pickedTypes.join(',')}`);
  return { brief: briefRecord, ideas, report };
}

// ─────────────────────────────────────────────────────────────────────────────
// RESEARCH REPORT — plain markdown showing our work for today
// ─────────────────────────────────────────────────────────────────────────────

function buildResearchReport(brief, ideas) {
  const { search_meta: sm = {} } = brief;
  const queries = (sm.queries_observed && sm.queries_observed.length)
    ? sm.queries_observed
    : (sm.queries_claude_claims || []);
  const results = sm.results_observed || [];

  const lines = [];
  lines.push(`# Research report — ${brief._date}`);
  lines.push('');
  lines.push(`**Brief for today**: ${brief.brief_for_today || '—'}`);
  lines.push('');

  lines.push('## What I searched');
  if (!sm.used) {
    lines.push('- Web search was OFF for this run (`MARKETING_RESEARCH_SEARCH=off`). I relied on training-data knowledge only.');
  } else if (queries.length) {
    for (const q of queries) lines.push(`- \`${q}\``);
  } else {
    lines.push('- Web search was enabled but no queries completed. Nothing cited — treat ideas below as "Jarvis\'s take".');
  }
  lines.push('');

  if (brief.topics) {
    lines.push('## Topic passes');
    for (const [name, t] of Object.entries(brief.topics)) {
      if (!t) { lines.push(`- **${name}**: no data`); continue; }
      lines.push(`- **${name}** — ${t.findings} findings · ${t.citations} citations`);
      if (t.takeaway) lines.push(`   - *${t.takeaway}*`);
    }
    lines.push('');
  }

  lines.push('## Sources I actually opened');
  if (results.length) {
    for (const r of results.slice(0, 15)) {
      const title = r.title ? r.title : r.url;
      lines.push(`- [${title}](${r.url})`);
    }
  } else {
    lines.push('- None. I had no verifiable citations — the links on today\'s cards fall back to Meta Ad Library search pages.');
  }
  lines.push('');

  lines.push('## Content-type rotation');
  lines.push(`- Allowed today: ${(brief.allowed_types || []).join(', ') || '—'}`);
  lines.push(`- Picked: ${(brief.picked_types || []).join(', ') || '—'}`);
  if (brief.recent_types_before && brief.recent_types_before.length) {
    lines.push(`- Recent history: ${brief.recent_types_before.slice(0, 8).join(', ')}`);
  }
  lines.push('');

  lines.push('## Per-idea backing');
  for (const idea of ideas) {
    const backing = idea.source_verified
      ? `citation: ${idea.source_url}`
      : (idea.source_url ? `fallback: ${idea.source_url}` : 'no source');
    lines.push(`- **${idea.id}** · ${idea.content_type} · *${idea.product_name}*`);
    lines.push(`   - ${idea.source_note || (idea.source_verified ? 'Based on cited finding.' : "Jarvis's take — no direct citation.")}`);
    lines.push(`   - ${backing}`);
  }
  lines.push('');

  lines.push('## What I can and cannot access');
  lines.push('- ✅ Anthropic `web_search` (via Claude) — public pages, indirect.');
  lines.push('- ✅ Shopify Admin API — our real orders, products, discount codes.');
  lines.push('- ✅ Meta Graph API — our OWN IG insights, FB Page data.');
  lines.push('- ⚠️ TikTok Creative Center — no API key; I can only search their public pages via `web_search`.');
  lines.push('- ⚠️ Meta Ad Library API (`/ads_archive`) — not enabled on our token; I link the public Ad Library search page instead of a specific ad.');

  return lines.join('\n');
}

export async function getTodaysReport() {
  return kv.get(`marketing:report:${todayKey()}`);
}

// Build the SHORT Telegram report — ~15 lines — meant to fit in one message
// so the operator skims it before touching the cards. The full version
// (buildResearchReport) stays in KV and renders on /mission.
function sourceDomain(url) {
  try { return new URL(url).host.replace(/^www\./, ''); } catch { return 'web'; }
}

function buildShortTelegramReport(briefRec, ideas) {
  const topicsMap = briefRec.topics || {};
  const topicsOrder = Array.isArray(briefRec.topics_ordered) && briefRec.topics_ordered.length
    ? briefRec.topics_ordered
    : Object.keys(topicsMap);

  const searchSummary = topicsOrder.map(t => {
    const rec = topicsMap[t];
    const label = rec?.label || TOPIC_CATALOG[t]?.short || t;
    const c = rec?.citations || 0;
    return `${escMd(label)} \\(${c}\\)`;
  }).join(' · ');

  // Top findings sourced from ideas' source_note + source_url (set by synth).
  const ideaFindings = ideas
    .filter(i => i.source_url && i.source_note)
    .slice(0, 3)
    .map(i => ({ note: String(i.source_note || '').slice(0, 140), url: i.source_url }));

  const lines = [];
  lines.push(`📊 *Research · ${escMd(briefRec._date)}*`);
  lines.push('');
  lines.push(`_Searched_ · ${searchSummary || '—'}`);
  lines.push('');
  lines.push(`*Top findings* _per web, unverified_`);
  for (let i = 0; i < ideaFindings.length; i++) {
    const f = ideaFindings[i];
    lines.push(`${i + 1}\\. ${escMd(f.note)} — [${escMd(sourceDomain(f.url))}](${escapeUrlMd(f.url)})`);
  }
  if (!ideaFindings.length) {
    lines.push('_No findings surfaced — ideas are Jarvis\'s take only._');
  }
  lines.push('');
  lines.push(`*Cards today*`);
  const emojiFor = {
    entertainment_hook: '🟡',
    story_world:        '🟣',
    editorial:          '⚪',
    promo:              '🟢',
    texture:            '🔵',
  };
  for (const idea of ideas) {
    const e = emojiFor[idea.content_type] || '◽';
    const product = (idea.product_name || '—').split(' - ')[0];
    const note = (idea.source_note || '').slice(0, 60);
    lines.push(`${e} \`${escMd(idea.id)}\` · ${escMd(idea.content_type)} · ${escMd(product)}${note ? ' — _' + escMd(note) + '_' : ''}`);
  }
  lines.push('');
  lines.push(`📁 _Full report on Mission Control_`);
  return lines.join('\n');
}

export async function sendResearchReportToTelegram() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return { skipped: 'no telegram' };
  const briefRec = await kv.get(`marketing:brief:${todayKey()}`);
  if (!briefRec) return { skipped: 'no brief' };

  const ideas = [];
  for (const id of briefRec.idea_ids || []) {
    const idea = await kv.get(`marketing:idea:${id}`);
    if (idea) ideas.push(idea);
  }
  const text = buildShortTelegramReport(briefRec, ideas);

  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'MarkdownV2', disable_web_page_preview: true }),
  });
  if (!r.ok) {
    const err = await r.text();
    console.warn('[marketing] short report send failed:', r.status, err.slice(0, 200));
    return { error: err.slice(0, 200) };
  }
  return { sent: 1, lines: text.split('\n').length };
}

// ─────────────────────────────────────────────────────────────────────────────
// IDEA CARDS — sent to Telegram immediately after research, before any gen
// ─────────────────────────────────────────────────────────────────────────────

function buildIdeaCardText(idea) {
  const verified = !!idea.source_verified;
  const whyLabel = verified ? '*Why*' : "*Why* _Jarvis's take_";
  const whyLine = `${whyLabel} ${escMd(idea.why_it_works || '')}`;

  const refParts = [];
  if (idea.source_url) {
    refParts.push(`[${escMd(idea.source_label || 'Source')}](${escapeUrlMd(idea.source_url)})`);
  }
  if (idea.adlib_url && idea.adlib_url !== idea.source_url) {
    refParts.push(`[See their current ads](${escapeUrlMd(idea.adlib_url)})`);
  }
  const refLine = refParts.length
    ? `*Reference* ${refParts.join(' · ')}`
    : `*Reference* ${escMd(idea.source_label || 'No direct example found — based on general trend')}`;

  const orderCount = Number(idea.recent_order_count_7d || 0);
  const productLine = orderCount > 0
    ? `${escMd(idea.product_name || '—')} \\(${orderCount} recent order${orderCount === 1 ? '' : 's'} last 7d\\)`
    : `${escMd(idea.product_name || '—')} \\(no recent orders in last 7d\\)`;

  const typeBadge = idea.content_type
    ? `· \`${escMd(idea.content_type.toUpperCase().replace(/_/g, ' '))}\``
    : '';

  const concept = idea.concept || '';
  const caption = idea.caption_draft || '';
  const hashtags = (idea.hashtags || []).map(h => escMd(h)).join(' ');

  // Shots — the operator's filming checklist. 3-5 lines.
  const shots = Array.isArray(idea.shots) ? idea.shots : [];
  const shotLines = shots.length
    ? shots.map((s, i) => {
        const n = s.n || (i + 1);
        const label = escMd(s.label || '');
        const time = escMd(s.time || '');
        const wear = s.wear ? `Wear: ${escMd(s.wear)}` : '';
        const where = s.where ? `Where: ${escMd(s.where)}` : '';
        const light = s.lighting ? `Light: ${escMd(s.lighting)}` : '';
        const sub = [wear, where, light].filter(Boolean).join(' · ');
        const header = [label, time].filter(Boolean).join(' · ');
        return `${n} · ${header}\n    ${sub}`;
      }).join('\n')
    : escMd('(no shot list — ask Jarvis to redo)');

  const promoLine = idea.content_type === 'promo' && idea.discount_code
    ? `\n*Discount code* \`${escMd(idea.discount_code)}\``
    : '';

  return `💡 *IDEA ${escMd(idea.id)}* ${typeBadge}
_${escMd(concept)}_

${whyLine}
${refLine}
*Hook* "${escMd(idea.hook || '')}"
*Product* ${productLine}
*Path* ${escMd(idea.suggested_path || 'shoot or jarvis')}${promoLine}

*Shot list*
${shotLines}

*Caption draft*
${escMd(caption)}

${hashtags}`;
}

export async function sendIdeaCards(ideas, { limit } = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    throw new Error('Telegram not configured — idea cards require TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID');
  }
  const list = Number.isFinite(limit) && limit > 0 ? ideas.slice(0, limit) : ideas;

  let sent = 0;
  for (const idea of list) {
    const cardText = buildIdeaCardText(idea);
    const keyboard = {
      inline_keyboard: [[
        { text: "🎥 I'll shoot it",   callback_data: `idea:${idea.id}:shoot`  },
        { text: '🤖 Jarvis makes it', callback_data: `idea:${idea.id}:jarvis` },
        { text: '⏭ Skip',             callback_data: `idea:${idea.id}:skip`   },
      ]],
    };
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: cardText,
        parse_mode: 'MarkdownV2',
        reply_markup: keyboard,
        disable_web_page_preview: true,
      }),
    });
    sent++;
  }
  return { sent };
}

export async function getIdea(id) { return kv.get(`marketing:idea:${id}`); }
async function saveIdea(idea) {
  await kv.set(`marketing:idea:${idea.id}`, idea, { ex: 60 * 60 * 24 * 30 });
}

// ─────────────────────────────────────────────────────────────────────────────
// 🎥 SHOOT PATH — generate a shot list and wait for the operator's upload
// ─────────────────────────────────────────────────────────────────────────────

const SHOT_LIST_SYSTEM = `You are a short-form video director. Produce a crisp shot list for a vertical (9:16) Reel/TikTok based on the given idea. 6-8 shots max. Each shot: description, angle/framing, duration (s), lighting, props. End with a 1-line music / vibe suggestion. Keep it practical — the operator is filming on an iPhone, alone, in natural light. No markdown headers, just a numbered list followed by "Music/Vibe: ..."`;

export async function generateShotList(idea) {
  // Disable SDK auto-retries — they stack on top of our AbortSignal budget.
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });
  const r = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 800,
    system: SHOT_LIST_SYSTEM,
    messages: [{
      role: 'user',
      content:
`Idea concept: ${idea.concept}
Hook: ${idea.hook}
Product: ${idea.product_name}
Why this works: ${idea.why_it_works}
Visual reference: ${idea.source_url || idea.example_link_raw || '(no direct reference — use the concept description)'}`,
    }],
  });
  const text = (r.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
  await recordSpend(0.02);
  return text;
}

export async function startShootPath(idea_id) {
  const idea = await getIdea(idea_id);
  if (!idea) throw new Error('idea not found: ' + idea_id);
  idea.status = 'awaiting_upload';
  idea.path = 'shoot';
  idea.path_chosen_at = Date.now();
  await saveIdea(idea);

  // Only one upload can be awaited at a time (single owner).
  await kv.set('marketing:awaiting_upload', idea_id, { ex: 60 * 60 * 48 });

  const shotList = await generateShotList(idea);

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const msg =
`🎥 *Shot list for ${escMd(idea.id)}*

${escMd(shotList)}

_Send me the final clip or photo set as a Telegram upload\\. Files over 20 MB won't download through the bot — reply with a Google Drive share link instead\\._`;
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: msg,
      parse_mode: 'MarkdownV2',
    }),
  });

  return { idea_id, shotList };
}

// Called by the webhook when the operator sends a video / photo / document
// after choosing "I'll shoot it". `fileSpec` = { file_id, mime_type, size } or
// { url } for Drive-link messages.
export async function handleOperatorUpload(fileSpec) {
  const ideaId = await kv.get('marketing:awaiting_upload');
  if (!ideaId) return { ignored: true, reason: 'no idea awaiting an upload' };
  const idea = await getIdea(ideaId);
  if (!idea) return { ignored: true, reason: 'awaiting idea vanished from KV' };

  let blobUrl, mediaType, note;

  if (fileSpec.file_id) {
    // Fetch via Telegram's getFile endpoint. Limited to 20 MB.
    if (fileSpec.size && fileSpec.size > TELEGRAM_MAX_DOWNLOAD_BYTES) {
      return {
        tooLarge: true,
        message: `File is ${(fileSpec.size / 1024 / 1024).toFixed(1)} MB — over Telegram's 20 MB bot download limit. Please share a Google Drive link instead (right-click → Share → anyone with link → copy, then paste in Telegram).`,
      };
    }
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const infoR = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${fileSpec.file_id}`);
    const info = await infoR.json();
    if (!info.ok) throw new Error('getFile failed: ' + JSON.stringify(info));
    const filePath = info.result.file_path;
    if (!filePath) throw new Error('getFile returned no file_path');
    const dl = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
    if (!dl.ok) throw new Error('Telegram file download HTTP ' + dl.status);
    const buf = Buffer.from(await dl.arrayBuffer());
    if (buf.byteLength > TELEGRAM_MAX_DOWNLOAD_BYTES) {
      return { tooLarge: true, message: 'File exceeded 20 MB during download. Share a Drive link instead.' };
    }
    const ext = (filePath.split('.').pop() || 'bin').toLowerCase();
    const suffix = ext.length <= 4 ? '.' + ext : '.bin';
    const name = `marketing/${todayKey()}/${randomUUID()}${suffix}`;
    const { url } = await put(name, buf, { access: 'public' });
    blobUrl = url;
    mediaType = /mp4|mov|avi|mkv|webm/.test(suffix) ? 'VIDEO' : 'IMAGE';
    note = `Uploaded ${(buf.byteLength / 1024 / 1024).toFixed(1)} MB via Telegram`;
  } else if (fileSpec.url) {
    const direct = normalizeDriveUrl(fileSpec.url);
    const dl = await fetch(direct);
    if (!dl.ok) throw new Error(`Could not fetch link ${direct}: HTTP ${dl.status}`);
    const buf = Buffer.from(await dl.arrayBuffer());
    const guessedExt = direct.includes('.mp4') ? '.mp4' : direct.includes('.mov') ? '.mov' : direct.includes('.jpg') ? '.jpg' : direct.includes('.png') ? '.png' : '.bin';
    const name = `marketing/${todayKey()}/${randomUUID()}${guessedExt}`;
    const { url } = await put(name, buf, { access: 'public' });
    blobUrl = url;
    mediaType = /mp4|mov|avi|webm/.test(guessedExt) ? 'VIDEO' : 'IMAGE';
    note = `Uploaded ${(buf.byteLength / 1024 / 1024).toFixed(1)} MB via link`;
  } else {
    throw new Error('Unknown fileSpec shape');
  }

  // Assemble the final piece and clear the awaiting flag.
  const piece = {
    id: pieceId(),
    idea_id: idea.id,
    path: 'shoot',
    media_type: mediaType,
    media_url: blobUrl,
    caption: idea.caption_draft,
    hashtags: idea.hashtags || [],
    concept: idea.concept,
    product_name: idea.product_name,
    status: 'ready_for_review',
    _date: todayKey(),
    _ts: Date.now(),
    _cost: 0,  // operator's own media, zero AI cost
  };
  await kv.set(`marketing:piece:${piece.id}`, piece, { ex: 60 * 60 * 24 * 30 });
  await kv.sadd('marketing:pieces:today', piece.id);
  idea.status = 'piece_ready';
  idea.piece_id = piece.id;
  await saveIdea(idea);
  await kv.del('marketing:awaiting_upload');
  return { piece, note };
}

function normalizeDriveUrl(url) {
  // Convert "https://drive.google.com/file/d/{id}/view..." to a direct
  // download URL. Passthrough anything else.
  const m = url.match(/drive\.google\.com\/file\/d\/([^\/\?]+)/);
  if (m) return `https://drive.google.com/uc?export=download&id=${m[1]}`;
  return url;
}

// ─────────────────────────────────────────────────────────────────────────────
// 🤖 JARVIS PATH — image-to-video via Higgsfield (premium) / Replicate (top)
// ─────────────────────────────────────────────────────────────────────────────

// Hard safety constraint appended to EVERY AI generation prompt (image or
// video). Our content must always show the real product on a clothed subject.
const SAFETY_RULE = `HARD SAFETY RULES — NON-NEGOTIABLE: The subject must be fully clothed in the product shown in the reference image. No nudity, no partial undress, no revealing poses, no suggestive content. Model styling is confident but modest. This is a fashion product shoot, not a lifestyle-sensual shoot.`;

function safetyRule(prompt) {
  const p = (prompt || '').trim();
  return `${p}\n\n${SAFETY_RULE}`;
}

// Per-generation cost estimates used for the cap check. These are deliberately
// generous so we ask the operator rather than silently overspending.
const EST_COST_HIGGSFIELD = 0.80;
const EST_COST_REPLICATE_I2V = 0.35;

export async function startJarvisPath(idea_id, { overrideCap = false } = {}) {
  const idea = await getIdea(idea_id);
  if (!idea) throw new Error('idea not found: ' + idea_id);

  const higgsConfigured = !!higgsfieldAuth();
  const est = higgsConfigured ? EST_COST_HIGGSFIELD : EST_COST_REPLICATE_I2V;

  if (!overrideCap) {
    const spend = await getSpendState(est);
    if (!spend.withinCap) {
      await requestCapOverride(idea, est);
      idea.status = 'awaiting_cap_override';
      await saveIdea(idea);
      return { awaitingCapOverride: true, estimated: est, current: spend.current, cap: spend.cap };
    }
  }

  idea.status = 'generating';
  idea.path = 'jarvis';
  idea.path_chosen_at = Date.now();
  await saveIdea(idea);

  // Resolve a reference image from Shopify so the garment is accurate.
  const product = await findProductImage(idea.product_name);
  const refImage = product?.image_url;

  // Hard safety constraints appended to every AI-generation prompt so no
  // run can produce nudity/suggestive content. The reference image is one
  // of our own product photos and the subject must stay in-product.
  const safePrompt = safetyRule(idea.video_prompt);

  let videoUrl, engine, spent;
  if (higgsConfigured) {
    try {
      videoUrl = await higgsfieldImageToVideo(safePrompt, refImage);
      engine = 'higgsfield';
      spent = EST_COST_HIGGSFIELD;
    } catch (err) {
      console.warn('[marketing] Higgsfield failed, falling back to Replicate:', err.message);
      videoUrl = await replicateImageToVideo(safePrompt, refImage);
      engine = 'replicate';
      spent = EST_COST_REPLICATE_I2V;
    }
  } else {
    videoUrl = await replicateImageToVideo(safePrompt, refImage);
    engine = 'replicate';
    spent = EST_COST_REPLICATE_I2V;
  }

  await recordSpend(spent);

  const piece = {
    id: pieceId(),
    idea_id: idea.id,
    path: 'jarvis',
    engine,
    media_type: 'VIDEO',
    media_url: videoUrl,
    caption: idea.caption_draft,
    hashtags: idea.hashtags || [],
    concept: idea.concept,
    product_name: idea.product_name,
    product_image_used: refImage || null,
    status: 'ready_for_review',
    _date: todayKey(),
    _ts: Date.now(),
    _cost: spent,
  };
  await kv.set(`marketing:piece:${piece.id}`, piece, { ex: 60 * 60 * 24 * 30 });
  await kv.sadd('marketing:pieces:today', piece.id);
  idea.status = 'piece_ready';
  idea.piece_id = piece.id;
  await saveIdea(idea);

  return { piece };
}

export async function skipIdea(idea_id) {
  const idea = await getIdea(idea_id);
  if (!idea) throw new Error('idea not found: ' + idea_id);
  idea.status = 'skipped';
  idea.path = 'skip';
  idea.path_chosen_at = Date.now();
  await saveIdea(idea);
  return { skipped: true };
}

// ── Higgsfield image-to-video (Muse Video 2.0 reference-to-video) ────────────
//
// Per docs.higgsfield.ai/docs/authentication.md the header is
//   Authorization: Key ${HF_API_KEY_ID}:${HF_API_KEY_SECRET}
// but Higgsfield also issues single combined keys (operators may paste the
// whole "ID:SECRET" string as HIGGSFIELD_API_KEY). We accept either shape:
//   - HIGGSFIELD_API_KEY_ID + HIGGSFIELD_API_KEY_SECRET → combine
//   - HIGGSFIELD_API_KEY (already "id:secret") → use verbatim
// If the single key is just one half, the server will return 401 with a
// clear error that gets surfaced back to the operator.

function higgsfieldAuth() {
  const id = process.env.HIGGSFIELD_API_KEY_ID;
  const secret = process.env.HIGGSFIELD_API_KEY_SECRET;
  if (id && secret) return `Key ${id}:${secret}`;
  const combined = process.env.HIGGSFIELD_API_KEY;
  if (combined) return `Key ${combined}`;
  return null;
}

async function higgsfieldImageToVideo(prompt, referenceImageUrl) {
  const auth = higgsfieldAuth();
  if (!auth) throw new Error('Higgsfield key(s) not set');

  // Muse Video 2.0 reference-to-video. Image URLs are passed as an array per
  // the API spec; prompt is required; aspect_ratio 9:16 and duration tuned
  // for a short Reel.
  const endpoint = process.env.HIGGSFIELD_ENDPOINT
    || 'https://api.higgsfield.ai/meta/muse-video-2.0/reference-to-video';

  const r = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Authorization': auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt,
      image_urls: referenceImageUrl ? [referenceImageUrl] : undefined,
      duration: 5,
      resolution: '720p',
      aspect_ratio: '9:16',
    }),
  });
  if (!r.ok) {
    const text = await r.text();
    throw new Error(`Higgsfield ${r.status}: ${text.slice(0, 280)}`);
  }
  const data = await r.json();

  // Direct completion (sync) — rare but documented.
  if (data.status === 'completed' && data.video?.url) {
    return await hostInBlob(data.video.url, '.mp4');
  }

  const statusUrl = data.status_url;
  if (!statusUrl) {
    throw new Error('Higgsfield: no status_url in response: ' + JSON.stringify(data).slice(0, 220));
  }

  // Poll (3s × 90 = up to 4.5 min).
  for (let i = 0; i < 90; i++) {
    await new Promise(r => setTimeout(r, 3000));
    const poll = await fetch(statusUrl, { headers: { 'Authorization': auth } });
    if (!poll.ok) continue;
    const p = await poll.json();
    const status = (p.status || '').toLowerCase();
    if (status === 'completed' && p.video?.url) {
      return await hostInBlob(p.video.url, '.mp4');
    }
    if (status === 'failed' || status === 'error' || status === 'cancelled') {
      throw new Error('Higgsfield failed: ' + JSON.stringify(p).slice(0, 220));
    }
  }
  throw new Error('Higgsfield poll timeout');
}

// ── Replicate image-to-video top-tier fallback ──────────────────────────────

async function replicateImageToVideo(prompt, referenceImageUrl) {
  const token = process.env.REPLICATE_TOKEN;
  if (!token) throw new Error('REPLICATE_TOKEN not set');
  const model = REPLICATE_I2V_MODEL;
  const r = await fetch(`https://api.replicate.com/v1/models/${model}/predictions`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Prefer': 'wait=60',
    },
    body: JSON.stringify({
      input: {
        prompt,
        start_image: referenceImageUrl || undefined,
        image:        referenceImageUrl || undefined,
        aspect_ratio: '9:16',
        duration:     5,
      },
    }),
  });
  if (!r.ok) {
    const err = await r.text();
    throw new Error(`Replicate i2v ${r.status}: ${err.slice(0, 250)}`);
  }
  let pred = await r.json();
  if (pred.status !== 'succeeded' && pred.status !== 'failed') {
    for (let i = 0; i < 90; i++) {
      await new Promise(r => setTimeout(r, 2000));
      const rr = await fetch(pred.urls.get, { headers: { Authorization: `Bearer ${token}` } });
      pred = await rr.json();
      if (pred.status === 'succeeded' || pred.status === 'failed') break;
    }
  }
  if (pred.status !== 'succeeded') throw new Error('Replicate i2v failed: ' + JSON.stringify(pred).slice(0, 200));
  const outUrl = Array.isArray(pred.output) ? pred.output[0] : pred.output;
  if (!outUrl) throw new Error('Replicate i2v: no output URL');
  return await hostInBlob(outUrl, '.mp4');
}

// ── Blob hosting (shared) ────────────────────────────────────────────────────

async function hostInBlob(sourceUrl, suffix) {
  const r = await fetch(sourceUrl);
  if (!r.ok) throw new Error('Could not fetch source media: ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  const name = `marketing/${todayKey()}/${randomUUID()}${suffix}`;
  const { url } = await put(name, buf, { access: 'public' });
  return url;
}

// ─────────────────────────────────────────────────────────────────────────────
// APPROVAL — Telegram (preferred) or Twilio SMS fallback
// ─────────────────────────────────────────────────────────────────────────────

export async function sendPreview(piece) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) throw new Error('Telegram not configured');

  const pathBadge = piece.path === 'shoot' ? '🎥 OPERATOR SHOT' : '🤖 JARVIS';
  const text =
`${pathBadge} — *Preview ${escMd(piece.id)}*
_${escMd(piece.concept || '')}_

${escMd(piece.caption || '')}

${(piece.hashtags || []).map(h => escMd(h)).join(' ')}`;

  const method = piece.media_type === 'VIDEO' ? 'sendVideo' : 'sendPhoto';
  const mediaField = piece.media_type === 'VIDEO' ? 'video' : 'photo';
  const body = {
    chat_id: chatId,
    [mediaField]: piece.media_url,
    caption: text,
    parse_mode: 'MarkdownV2',
    reply_markup: {
      inline_keyboard: [[
        { text: '✅ Approve', callback_data: `piece:${piece.id}:approve` },
        { text: '❌ Reject', callback_data: `piece:${piece.id}:reject`  },
        { text: '🔄 Redo',   callback_data: `piece:${piece.id}:redo`    },
      ]],
    },
  };
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Telegram preview ${res.status}: ${err.slice(0, 200)}`);
  }
  return { sent: true };
}

// Escape all MarkdownV2 reserved chars per Telegram spec.
function escMd(s) {
  return String(s || '').replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, '\\$1');
}

// Inside a MarkdownV2 link URL, only `)` and `\` must be escaped.
function escapeUrlMd(url) {
  return String(url || '').replace(/[\\)]/g, '\\$&');
}

// ─────────────────────────────────────────────────────────────────────────────
// APPROVAL CALLBACK — called by the webhook
// ─────────────────────────────────────────────────────────────────────────────

export async function getPiece(pieceId) {
  return kv.get(`marketing:piece:${pieceId}`);
}

export async function markApproved(pieceId) {
  const piece = await kv.get(`marketing:piece:${pieceId}`);
  if (!piece) throw new Error('piece not found: ' + pieceId);
  piece.status = 'approved';
  piece.approved_at = Date.now();
  await kv.set(`marketing:piece:${pieceId}`, piece, { ex: 60 * 60 * 24 * 14 });
  await kv.srem(`marketing:pending`, pieceId);
  return piece;
}

export async function markRejected(pieceId, notes = '') {
  const piece = await kv.get(`marketing:piece:${pieceId}`);
  if (!piece) throw new Error('piece not found: ' + pieceId);
  piece.status = 'rejected';
  piece.rejected_at = Date.now();
  piece.rejection_notes = notes;
  await kv.set(`marketing:piece:${pieceId}`, piece, { ex: 60 * 60 * 24 * 14 });
  await kv.srem(`marketing:pending`, pieceId);
  return piece;
}

// ─────────────────────────────────────────────────────────────────────────────
// POST — publish to Instagram via Graph API
// ─────────────────────────────────────────────────────────────────────────────

export async function postApprovedPiece(pieceId) {
  const piece = await kv.get(`marketing:piece:${pieceId}`);
  if (!piece) throw new Error('piece not found: ' + pieceId);
  if (piece.status !== 'approved') throw new Error('piece not approved: ' + pieceId);

  const igUserId = await getIgAccountId();
  const token = process.env.META_ACCESS_TOKEN;
  const captionWithTags = `${piece.caption}\n\n${piece.hashtags.join(' ')}`;

  const body = new URLSearchParams({ access_token: token, caption: captionWithTags });
  if (piece.media_type === 'VIDEO') {
    body.set('media_type', 'REELS');
    body.set('video_url', piece.media_url);
  } else {
    body.set('image_url', piece.media_url);
  }

  // Step 1 — create container
  const create = await fetch(`${META_API}/${igUserId}/media`, { method: 'POST', body });
  if (!create.ok) {
    const err = await create.text();
    throw new Error(`IG create ${create.status}: ${err.slice(0, 200)}`);
  }
  const { id: containerId } = await create.json();

  // Step 2 — for videos, poll container status until FINISHED
  if (piece.media_type === 'VIDEO') {
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 3000));
      const s = await metaGet(`${META_API}/${containerId}?fields=status_code&access_token=${token}`);
      if (s.status_code === 'FINISHED') break;
      if (s.status_code === 'ERROR') throw new Error('IG container error');
    }
  }

  // Step 3 — publish
  const pub = await fetch(`${META_API}/${igUserId}/media_publish`, {
    method: 'POST',
    body: new URLSearchParams({ access_token: token, creation_id: containerId }),
  });
  if (!pub.ok) {
    const err = await pub.text();
    throw new Error(`IG publish ${pub.status}: ${err.slice(0, 200)}`);
  }
  const { id: igPostId } = await pub.json();

  piece.status = 'posted';
  piece.ig_post_id = igPostId;
  piece.posted_at = Date.now();
  await kv.set(`marketing:piece:${pieceId}`, piece, { ex: 60 * 60 * 24 * 30 });
  await kv.sadd(`marketing:posted`, pieceId);

  console.log(`[marketing] posted ${pieceId} → IG ${igPostId}`);
  return { ig_post_id: igPostId, piece };
}

// ─────────────────────────────────────────────────────────────────────────────
// META scope check
// ─────────────────────────────────────────────────────────────────────────────

export async function checkMetaScopes() {
  const token = process.env.META_ACCESS_TOKEN;
  if (!token) return { ok: false, error: 'META_ACCESS_TOKEN missing' };
  const r = await fetch(`${META_API}/me/permissions?access_token=${token}`);
  if (!r.ok) return { ok: false, status: r.status, error: await r.text() };
  const data = await r.json();
  const granted = new Set((data.data || []).filter(p => p.status === 'granted').map(p => p.permission));
  const needed = [
    'instagram_basic',
    'instagram_content_publish',
    'instagram_manage_insights',
    'pages_show_list',
    'pages_read_engagement',
    'pages_manage_posts',
    'business_management',
  ];
  const missing = needed.filter(s => !granted.has(s));
  return {
    ok: missing.length === 0,
    granted: [...granted],
    missing,
    ready_for: {
      instagram_posting: granted.has('instagram_content_publish') && granted.has('instagram_basic'),
      facebook_page_posting: granted.has('pages_manage_posts'),
      insights_tracking: granted.has('instagram_manage_insights') && granted.has('pages_read_engagement'),
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Telegram webhook verification + signature helpers
// ─────────────────────────────────────────────────────────────────────────────

export function telegramSecretOk(req) {
  // Accept either a dedicated webhook secret or fall back to the operator
  // passcode so no extra env var has to be set to wire approvals.
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET
                || process.env.OPERATOR_PASSCODE
                || '';
  const got = req.headers['x-telegram-bot-api-secret-token'] || '';
  return !!expected && expected === got;
}

export async function telegramRegisterWebhook(originBase) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN not set');
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET || process.env.OPERATOR_PASSCODE;
  if (!secret) throw new Error('No webhook secret available (set OPERATOR_PASSCODE or TELEGRAM_WEBHOOK_SECRET)');

  const webhookUrl = `${originBase}/api/webhook/approval?source=telegram`;
  const r = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: webhookUrl,
      secret_token: secret,
      allowed_updates: ['callback_query', 'message'],
      drop_pending_updates: true,
    }),
  });
  const data = await r.json();
  if (!r.ok || !data.ok) {
    throw new Error(`Telegram setWebhook ${r.status}: ${JSON.stringify(data)}`);
  }
  // Sanity read-back
  const info = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`).then(r => r.json());
  return { webhookUrl, telegram: data, info: info.result };
}

export function twilioSigOk(authToken, reqUrl, params, signature) {
  const sorted = Object.keys(params).sort();
  const str = reqUrl + sorted.map(k => k + params[k]).join('');
  const expected = createHmac('sha1', authToken).update(str, 'utf8').digest('base64');
  return expected === signature;
}
