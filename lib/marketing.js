import Anthropic from '@anthropic-ai/sdk';
import { kv } from '@vercel/kv';
import { put } from '@vercel/blob';
import { createHmac, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import sharp from 'sharp';

// Bundled Inter font. Read once at module load; base64-embed into the
// storyboard SVG so sharp/librsvg can render real glyphs without relying on
// system fonts (the Vercel Node runtime has none).
const __dirname = dirname(fileURLToPath(import.meta.url));
let INTER_B64 = '';
try {
  const buf = readFileSync(join(__dirname, '..', 'fonts', 'Inter.ttf'));
  INTER_B64 = buf.toString('base64');
} catch (err) {
  console.warn('[marketing] Inter font not found, labels may render as boxes:', err.message);
}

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

const RESEARCH_TOPICS = ['tiktok', 'adlib', 'brands'];

function topicSystem(topic) {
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

  const topicLines = {
    tiktok: `TOPIC: TikTok Creative Center + trending apparel content.
Specifically search for: top apparel ads on ads.tiktok.com/business/creativecenter, trending TikTok hashtags for streetwear/quiet-luxury, trending TikTok sounds used by apparel brands.
Comparable brands to look for: Wants & Needs, Comfrt, Alo, Represent.`,
    adlib: `TOPIC: Meta Ad Library — long-running (= converting) ads.
Specifically search facebook.com/ads/library for ACTIVE ads from these brands and pull their format: Broken Planet, Cole Buxton, Entire Studios, Fear of God Essentials, COS. Long-running ads are the ones worth copying — they wouldn't still be running if they weren't converting.`,
    brands: `TOPIC: Comparable brands' recent organic content.
Specifically search for: Aimé Leon Dore recent Reels, Entire Studios recent IG posts, Represent new campaigns, Cole Buxton latest shoots. We want to see what formats they are shipping THIS week — editorials, hooks, world-building, texture.`,
  };

  return `${common}

${topicLines[topic] || `TOPIC: ${topic}`}`;
}

export async function runResearchTopic(topic) {
  if (!RESEARCH_TOPICS.includes(topic)) throw new Error('unknown research topic: ' + topic);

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

YOUR FINAL MESSAGE MUST BE EXACTLY ONE JSON OBJECT AND NOTHING ELSE. Schema:
{
  "brief_for_today": "2-3 sentence summary of what we lean into this week, grounded in the findings",
  "formats": [
    {
      "name": "short label",
      "why_it_works": "1-2 sentences — tie to a specific finding",
      "example_link": "the URL from the finding (must come from the findings array)",
      "source_note": "which finding this maps to",
      "brand_name": "proper name",
      "brand_handle": "IG handle without @"
    }
  ],
  "ideas": [
    {
      "content_type": "one of: ${allowedTypes.join(' | ')}",
      "concept": "specific concrete piece (2-3 sentences) referencing a real product",
      "product_name": "exact product title from the catalog",
      "why_it_works": "1 sentence citing the specific finding",
      "example_link": "the URL this idea is modelled on (must come from findings)",
      "source_note": "the specific finding (quote or paraphrase)",
      "brand_name": "proper name",
      "brand_handle": "IG handle without @",
      "hook": "the first 1-2 seconds, verbatim",
      "caption_draft": "IG caption in our voice — English with occasional Spanish/Spanglish touches, understated, no emoji walls. 1-3 lines.",
      "hashtags": ["#..."],
      "video_prompt": "image-to-video prompt — 9:16, 5-8s, cinematic, no text overlays. Garment comes as a reference image.",
      "suggested_path": "shoot | jarvis",
      "discount_code": "only for content_type='promo', else empty"
    }
  ]
}

Return exactly 3 formats and exactly 3 ideas.`;
}

export async function runResearchSynth() {
  const [igUserId, shopSnap, recentTypes, discountCodes, tiktok, adlib, brands] = await Promise.all([
    getIgAccountId().catch(() => null),
    getOurShopSnapshot(),
    getRecentTypes(),
    listActiveDiscountCodes().catch(() => []),
    kv.get(`marketing:research:topic:tiktok:${todayKey()}`).catch(() => null),
    kv.get(`marketing:research:topic:adlib:${todayKey()}`).catch(() => null),
    kv.get(`marketing:research:topic:brands:${todayKey()}`).catch(() => null),
  ]);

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

  // Cap each topic to its top 4 findings to keep the synth prompt lean
  // (we were timing out at 55s on the Anthropic call otherwise).
  const topicDump = topic => {
    if (!topic || !Array.isArray(topic.findings) || !topic.findings.length) {
      return `(no usable findings for topic "${topic?.topic || '—'}")`;
    }
    return topic.findings.slice(0, 4).map((f, i) =>
      `  ${i + 1}. [${f.relevant_to || 'general'}] ${String(f.insight || '').slice(0, 260)}\n     → ${f.source_url || '(no URL)'}`.trim()
    ).join('\n');
  };

  const allCitations = new Set();
  for (const r of [tiktok, adlib, brands]) {
    for (const f of r?.findings || []) {
      if (f?.source_url) allCitations.add(f.source_url);
    }
    for (const c of r?.citations_observed || []) {
      if (c?.url) allCitations.add(c.url);
    }
  }

  const hasActiveDiscounts = discountCodes.length > 0;
  const allowedTypes = pickAllowedTypes(recentTypes, hasActiveDiscounts);

  const userPrompt = `DATA SNAPSHOT:
Shopify 7d: revenue $${shopSnap.revenue_7d ?? '—'}, orders ${shopSnap.orders_7d ?? '—'}, AOV $${shopSnap.aov_7d ?? '—'}
Real product order counts (last 7d) — only truth:
${productLines}
Our top 5 recent IG posts by engagement: ${JSON.stringify(topPosts)}
Active Shopify discount codes: ${hasActiveDiscounts ? discountCodes.map(c => `${c.code} (${c.title || 'discount'})`).join(', ') : 'NONE'}

RESEARCH FINDINGS FROM TODAY'S 3 TOPIC PASSES:

TikTok Creative Center + trending apparel:
${topicDump(tiktok)}

Meta Ad Library (long-running = converting):
${topicDump(adlib)}

Comparable brands' recent content:
${topicDump(brands)}

Synthesize into 3 ideas per the schema. Every product_name must appear in the order-counts list above. Every example_link must be a URL from the findings above.`;

  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });
  const result = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 2800,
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

  const ideas = [];
  const pickedTypes = [];
  for (const raw of brief.ideas || []) {
    const src = await resolveSource(raw, allCitations);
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
  await pushRecentTypes(pickedTypes);

  const allQueries = [];
  const allResults = [];
  for (const r of [tiktok, adlib, brands]) {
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
    topics: {
      tiktok: tiktok ? { findings: tiktok.findings?.length || 0, citations: tiktok.citations_count || 0, takeaway: tiktok.takeaway } : null,
      adlib:  adlib  ? { findings: adlib.findings?.length  || 0, citations: adlib.citations_count  || 0, takeaway: adlib.takeaway  } : null,
      brands: brands ? { findings: brands.findings?.length || 0, citations: brands.citations_count || 0, takeaway: brands.takeaway } : null,
    },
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

export async function sendResearchReportToTelegram() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return { skipped: 'no telegram' };
  const rec = await getTodaysReport();
  if (!rec?.md) return { skipped: 'no report' };

  // Telegram message limit is 4096 chars; markdown-escape then chunk.
  const escaped = escMd(rec.md);
  const chunks = [];
  let remaining = escaped;
  while (remaining.length > 3800) {
    let cut = remaining.lastIndexOf('\n', 3800);
    if (cut < 2000) cut = 3800;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining) chunks.push(remaining);

  for (const chunk of chunks) {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: chunk, parse_mode: 'MarkdownV2', disable_web_page_preview: true }),
    });
  }
  return { sent: chunks.length };
}

// ─────────────────────────────────────────────────────────────────────────────
// IDEA CARDS — sent to Telegram immediately after research, before any gen
// ─────────────────────────────────────────────────────────────────────────────

function buildIdeaCardText(idea) {
  const verified = !!idea.source_verified;
  // "Why" is honest: if we have a verified source, state it plainly; else
  // label it as Jarvis's take so the operator knows it's analyst reasoning,
  // not data.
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

  const concept = idea.concept || '';
  const caption = idea.caption_draft || '';
  const hashtags = (idea.hashtags || []).map(h => escMd(h)).join(' ');

  return `💡 *IDEA ${escMd(idea.id)}*
_${escMd(concept)}_

${whyLine}
${refLine}
*Hook* "${escMd(idea.hook || '')}"
*Product* ${productLine}
*Path* ${escMd(idea.suggested_path || 'shoot or jarvis')}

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

  // Generate storyboard strips for all ideas in parallel to fit the 60s cap.
  // Each strip is 3 separately-generated frames composed in-code with sharp.
  const storyboards = await Promise.all(
    list.map(idea => generateStoryboardStripForIdea(idea).catch(err => {
      console.warn('[marketing] storyboard failed for', idea.id, err.message);
      return null;
    }))
  );

  let sent = 0;
  for (let i = 0; i < list.length; i++) {
    const idea = list[i];
    const storyboard = storyboards[i];
    const cardText = buildIdeaCardText(idea);
    const keyboard = {
      inline_keyboard: [[
        { text: "🎥 I'll shoot it",   callback_data: `idea:${idea.id}:shoot`  },
        { text: '🤖 Jarvis makes it', callback_data: `idea:${idea.id}:jarvis` },
        { text: '⏭ Skip',             callback_data: `idea:${idea.id}:skip`   },
      ]],
    };

    // Two messages per idea:
    //  1. storyboard strip (photo, no caption, no buttons)
    //  2. idea text + Approve/Reject-style buttons
    if (storyboard?.url) {
      await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, photo: storyboard.url }),
      });
    }
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: cardText,
        parse_mode: 'MarkdownV2',
        reply_markup: keyboard,
      }),
    });
    sent++;
  }
  return { sent };
}

// ─────────────────────────────────────────────────────────────────────────────
// STORYBOARD — 3 separately generated frames, composited in-code as a strip
// with text labels drawn by code. Generating all panels in one image mixes
// subjects and leaves empty cells, so we do one clean shot per prompt.
// ─────────────────────────────────────────────────────────────────────────────

async function decomposeShots(idea) {
  // Cached on the idea? Reuse.
  if (Array.isArray(idea.shots) && idea.shots.length >= 3 && idea.person_description) {
    return { person_description: idea.person_description, shots: idea.shots.slice(0, 3) };
  }
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });
  const system = `You are a short-form video storyboard director. Break the given reel concept into EXACTLY 3 shots that together tell the sequence. For each shot pick a single clear framing, a single clear action, a setting, and a lighting description. Keep ONE consistent subject across all 3 shots — describe them once in person_description. Return JSON ONLY, no preamble or trailing text.

Schema:
{
  "person_description": "one sentence about the subject that stays identical across all 3 shots — e.g. 'young man, mid-20s, slim build, short dark hair, clean-shaven, warm olive skin'",
  "shots": [
    {
      "n": 1,
      "framing": "extreme close-up | close-up | medium | wide | POV",
      "action": "one specific action — no multi-step descriptions",
      "setting": "where it takes place",
      "lighting": "describe the light quality",
      "label": "SHORT 2-4 word caption for the strip (e.g. 'Tight on stripe')",
      "time": "the window in the reel, e.g. '0–2s'"
    },
    { "n": 2, ... },
    { "n": 3, ... }
  ]
}`;
  const r = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 800,
    system,
    messages: [{
      role: 'user',
      content: `Concept: ${idea.concept}
Hook: ${idea.hook}
Product: ${idea.product_name}`,
    }],
  }, { signal: AbortSignal.timeout(25_000) });
  const text = (r.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
  const parsed = extractJson(text);
  if (!parsed || !Array.isArray(parsed.shots) || parsed.shots.length < 3) {
    throw new Error('shot decomposition did not return 3 shots');
  }
  await recordSpend(0.02);
  return {
    person_description: parsed.person_description || 'a single subject, consistent across all shots',
    shots: parsed.shots.slice(0, 3),
  };
}

function framePrompt(shot, personDescription, productName) {
  return `Photo-real cinematic still, 9:16 vertical aspect ratio, quiet luxury streetwear editorial.
Framing: ${shot.framing}.
Subject: ${personDescription}.
Single action: ${shot.action}.
Setting: ${shot.setting}.
Lighting: ${shot.lighting}.
Product worn/shown (match the reference image exactly, including colour and panelling): ${productName}.
Mood: moody, understated, muted desaturated palette, natural film grain.
No text, no captions, no watermarks, no logos, no on-screen UI.`;
}

async function generateOneFrame(shot, personDescription, productName, refImage) {
  const prompt = framePrompt(shot, personDescription, productName);
  const auth = higgsfieldAuth();
  if (auth && refImage) {
    try {
      const endpoint = process.env.HIGGSFIELD_IMAGE_REF_ENDPOINT
        || 'https://api.higgsfield.ai/alibaba/qwen-image-3/edit';
      const body = { prompt, resolution: '1k', aspect_ratio: '9:16', image_urls: [refImage] };
      return await higgsfieldImageCall(endpoint, body, auth);
    } catch (err) {
      console.warn('[marketing] Higgsfield ref-image frame failed:', err.message);
    }
  }
  if (auth) {
    try {
      const endpoint = process.env.HIGGSFIELD_IMAGE_T2I_ENDPOINT
        || 'https://api.higgsfield.ai/z-image/turbo';
      const body = { prompt, resolution: '1k', aspect_ratio: '9:16' };
      return await higgsfieldImageCall(endpoint, body, auth);
    } catch (err) {
      console.warn('[marketing] Higgsfield t2i frame failed:', err.message);
    }
  }
  // Last resort: Flux schnell. No reference image, so the garment won't be
  // exact, but at least the strip isn't empty.
  return await replicateFluxSchnellImage(prompt);
}

function escapeXml(s) {
  return String(s || '').replace(/[&<>"']/g, c => (
    c === '&' ? '&amp;' :
    c === '<' ? '&lt;' :
    c === '>' ? '&gt;' :
    c === '"' ? '&quot;' :
                '&apos;'
  ));
}

// Compose 3 frame buffers into one horizontal strip, with a black label bar
// across the bottom drawn as an SVG overlay (fonts via sharp's default
// Fontconfig on the Vercel runtime). Sizes tuned for Telegram photo preview.
async function composeStoryboardStrip(frameUrls, labels) {
  const FRAME_W = 540;   // single frame width
  const FRAME_H = 960;   // 9:16 → 540 × 960
  const GAP = 8;         // thin divider between frames
  const LABEL_H = 90;
  const TOTAL_W = FRAME_W * 3 + GAP * 2;
  const TOTAL_H = FRAME_H + LABEL_H;

  // Download all 3 frames
  const bufs = await Promise.all(
    frameUrls.map(async u => {
      const r = await fetch(u);
      if (!r.ok) throw new Error('frame fetch: ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    })
  );

  // Normalize each frame to the same W×H (crop to cover).
  const frames = await Promise.all(
    bufs.map(b => sharp(b).resize(FRAME_W, FRAME_H, { fit: 'cover', position: 'attention' }).jpeg({ quality: 88 }).toBuffer())
  );

  // SVG label bar: black background, three centred labels per column.
  // The font is embedded as base64 so librsvg renders glyphs without any
  // system-font dependency.
  const colCenters = [
    FRAME_W / 2,
    FRAME_W + GAP + FRAME_W / 2,
    FRAME_W * 2 + GAP * 2 + FRAME_W / 2,
  ];
  const fontStyle = INTER_B64
    ? `<style>@font-face { font-family: 'Inter'; src: url('data:font/ttf;base64,${INTER_B64}') format('truetype'); font-weight: 100 900; }</style>`
    : '';
  const svg = `<svg width="${TOTAL_W}" height="${LABEL_H}" xmlns="http://www.w3.org/2000/svg">
    ${fontStyle}
    <rect width="${TOTAL_W}" height="${LABEL_H}" fill="#0a0a0a"/>
    ${labels.map((l, i) => `<text x="${colCenters[i]}" y="58" fill="#e6f6f1" font-family="Inter, Helvetica, Arial, sans-serif" font-size="30" text-anchor="middle" font-weight="600" letter-spacing="1.2">${escapeXml(l)}</text>`).join('')}
  </svg>`;

  const composites = [
    { input: frames[0], top: 0, left: 0 },
    { input: frames[1], top: 0, left: FRAME_W + GAP },
    { input: frames[2], top: 0, left: FRAME_W * 2 + GAP * 2 },
    { input: Buffer.from(svg), top: FRAME_H, left: 0 },
  ];

  return await sharp({
    create: { width: TOTAL_W, height: TOTAL_H, channels: 3, background: '#000000' },
  }).composite(composites).jpeg({ quality: 88 }).toBuffer();
}

async function generateStoryboardStripForIdea(idea) {
  // Persisted? Reuse it.
  if (idea.storyboard_url) {
    return { url: idea.storyboard_url, engine: idea.storyboard_engine || 'cached' };
  }
  const product = await findProductImage(idea.product_name).catch(() => null);
  const refImage = product?.image_url || null;

  const { person_description, shots } = await decomposeShots(idea);

  // Generate the 3 frames in parallel to fit the function budget.
  const frameUrls = await Promise.all(
    shots.map(shot => generateOneFrame(shot, person_description, idea.product_name, refImage))
  );
  if (frameUrls.some(u => !u)) throw new Error('one of the frame gens returned no URL');

  const labels = shots.map((s, i) => `${i + 1} · ${s.label || ''} · ${s.time || ''}`.replace(/\s+·\s+$/, ''));
  const stripBuf = await composeStoryboardStrip(frameUrls, labels);

  const name = `marketing/${todayKey()}/${randomUUID()}-strip.jpg`;
  const { url } = await put(name, stripBuf, { access: 'public', contentType: 'image/jpeg' });

  await recordSpend(0.06); // ~3 × Higgsfield image cost; adjust if we switch models

  idea.shots = shots;
  idea.person_description = person_description;
  idea.storyboard_url = url;
  idea.storyboard_engine = 'higgsfield-strip';
  idea.storyboard_frame_urls = frameUrls;
  await kv.set(`marketing:idea:${idea.id}`, idea, { ex: 60 * 60 * 24 * 30 });

  return { url, engine: 'higgsfield-strip' };
}

async function higgsfieldImageCall(endpoint, body, auth) {
  const r = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Authorization': auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const text = await r.text();
    throw new Error(`Higgsfield img ${r.status}: ${text.slice(0, 220)}`);
  }
  const data = await r.json();
  const direct = data?.image?.url || data?.images?.[0]?.url;
  if (data?.status === 'completed' && direct) return await hostInBlob(direct, '.jpg');
  const statusUrl = data?.status_url;
  if (!statusUrl) throw new Error('Higgsfield img: no status_url: ' + JSON.stringify(data).slice(0, 200));
  for (let i = 0; i < 25; i++) {
    await new Promise(r => setTimeout(r, 2000));
    const poll = await fetch(statusUrl, { headers: { 'Authorization': auth } });
    if (!poll.ok) continue;
    const p = await poll.json();
    const s = (p?.status || '').toLowerCase();
    const u = p?.image?.url || p?.images?.[0]?.url;
    if (s === 'completed' && u) return await hostInBlob(u, '.jpg');
    if (['failed', 'error', 'cancelled'].includes(s)) {
      throw new Error('Higgsfield img failed: ' + JSON.stringify(p).slice(0, 220));
    }
  }
  throw new Error('Higgsfield img poll timeout');
}

async function replicateFluxSchnellImage(prompt) {
  const token = process.env.REPLICATE_TOKEN;
  if (!token) throw new Error('REPLICATE_TOKEN not set');
  const r = await fetch('https://api.replicate.com/v1/models/black-forest-labs/flux-schnell/predictions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Prefer': 'wait=50',
    },
    body: JSON.stringify({
      input: {
        prompt,
        aspect_ratio: '1:1',
        output_format: 'jpg',
        num_inference_steps: 4,
      },
    }),
  });
  if (!r.ok) throw new Error(`Flux ${r.status}: ${(await r.text()).slice(0, 220)}`);
  let pred = await r.json();
  if (pred.status !== 'succeeded' && pred.status !== 'failed') {
    for (let i = 0; i < 25; i++) {
      await new Promise(r => setTimeout(r, 1500));
      const rr = await fetch(pred.urls.get, { headers: { Authorization: `Bearer ${token}` } });
      pred = await rr.json();
      if (pred.status === 'succeeded' || pred.status === 'failed') break;
    }
  }
  if (pred.status !== 'succeeded') throw new Error('Flux failed: ' + JSON.stringify(pred).slice(0, 200));
  const out = Array.isArray(pred.output) ? pred.output[0] : pred.output;
  if (!out) throw new Error('Flux: no output URL');
  return await hostInBlob(out, '.jpg');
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

  let videoUrl, engine, spent;
  if (higgsConfigured) {
    try {
      videoUrl = await higgsfieldImageToVideo(idea.video_prompt, refImage);
      engine = 'higgsfield';
      spent = EST_COST_HIGGSFIELD;
    } catch (err) {
      console.warn('[marketing] Higgsfield failed, falling back to Replicate:', err.message);
      videoUrl = await replicateImageToVideo(idea.video_prompt, refImage);
      engine = 'replicate';
      spent = EST_COST_REPLICATE_I2V;
    }
  } else {
    videoUrl = await replicateImageToVideo(idea.video_prompt, refImage);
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
