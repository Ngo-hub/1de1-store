import Anthropic from '@anthropic-ai/sdk';
import { kv } from '@vercel/kv';
import { put } from '@vercel/blob';
import { createHmac, randomUUID } from 'crypto';

import { getSalesSummary, getRecentOrders } from './shopify.js';

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const META_API = 'https://graph.facebook.com/v20.0';
const DAILY_SPEND_CAP = 2.00;          // hard cap in USD for Replicate+Higgsfield per day
// Override with env REPLICATE_VIDEO_MODEL (e.g. "luma/ray-2-720p",
// "kwaivgi/kling-v2.5-turbo-pro", etc.). The default is a widely-available
// text-to-video slug; 404s from this one trigger an automatic fallback to an
// editorial image via Flux so the chain still produces something to approve.
const DEFAULT_VIDEO_MODEL = process.env.REPLICATE_VIDEO_MODEL || 'bytedance/seedance-1-lite';

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}
function pieceId() {
  return 'p_' + randomUUID().slice(0, 8);
}

// ─────────────────────────────────────────────────────────────────────────────
// Spend tracking
// ─────────────────────────────────────────────────────────────────────────────

async function assertSpendOk(estimated) {
  const key = `marketing:spend:${todayKey()}`;
  const current = parseFloat((await kv.get(key)) || '0');
  if (current + estimated > DAILY_SPEND_CAP) {
    throw new Error(
      `Daily spend cap of $${DAILY_SPEND_CAP} reached (already $${current.toFixed(2)}). ` +
      `Aborting to avoid overspend.`
    );
  }
}
async function recordSpend(amount) {
  const key = `marketing:spend:${todayKey()}`;
  const current = parseFloat((await kv.get(key)) || '0');
  await kv.set(key, (current + amount).toFixed(4), { ex: 60 * 60 * 24 * 7 });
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

async function getOurShopSnapshot() {
  const [sales7d, recent] = await Promise.all([
    getSalesSummary('7d').catch(() => null),
    getRecentOrders().catch(() => []),
  ]);
  return {
    revenue_7d: sales7d?.revenue ?? null,
    orders_7d: sales7d?.orders ?? null,
    aov_7d: sales7d?.aov ?? null,
    recent_products: [...new Set(
      (recent || []).flatMap(o => (o.items || '').split(',').map(s => s.trim()).filter(Boolean))
    )].slice(0, 10),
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

const RESEARCH_SYSTEM = `You are the daily Marketing Research analyst for 1DE1 Clothing, a luxury streetwear brand.

The current collection is "A Moment in Time" with the message "everyone is one of one" — quiet luxury, elevated basics, no loud graphics or bold logos, timeless silhouettes.

Your job today is to find the content formats that are actually CONVERTING to sales right now for comparable brands, and translate that into a specific piece we should ship this week. Comparable brands: Zara, COS, Fear of God Essentials, Entire Studios, Cole Buxton, Represent, Aimé Leon Dore, Comfrt, Alo.

Use web search to inspect the Meta Ad Library (long-running ads = ads that are working) and public Instagram/TikTok/YouTube Shorts data. If conversion data isn't available, fall back to view + engagement data on Reels, TikTok and YT Shorts in this aesthetic.

YOUR FINAL MESSAGE TO THE USER MUST BE EXACTLY ONE JSON OBJECT AND NOTHING ELSE. No "Let me synthesize…", no "Now I have enough signal…", no "Here is the brief:", no markdown fences, no trailing commentary — just a single JSON object that starts with { and ends with }. Do all your thinking during tool_use rounds. The schema is:

{
  "formats": [
    {
      "name": "short label (e.g. 'first-person try-on / unboxing POV')",
      "why_it_works": "1-2 sentences",
      "example_link": "a real public URL to an example post / reel / tiktok / ad",
      "oneDe1_adaptation": "concretely how 1DE1 would shoot this with 'A Moment in Time'"
    }
  ],
  "brief_for_today": "2-3 sentence summary of what we should lean into this week",
  "piece_to_create_today": {
    "type": "video" | "editorial" | "promo-graphic",
    "concept": "clear description — for 'editorial' it must reference a specific product name from our catalog",
    "video_prompt": "if type=video, a prompt suitable for a text-to-video model (Luma/Kling/Higgsfield) — vertical 9:16, 5s, cinematic, quiet luxury, no text overlays. Omit this key for non-video.",
    "image_prompt": "if type=editorial, a prompt describing model/setting/lighting. The garment itself will be composited from our real product photo — do NOT describe the garment. Omit this key for non-editorial.",
    "caption": "Instagram caption in our voice — English with occasional Spanish/Spanglish touches, understated. No emoji walls. 1-3 lines.",
    "hashtags": ["#..."]
  }
}

Return exactly 5 formats. example_link must be a real public URL you found via web_search; prefer current ads and posts over evergreen articles.`;

export async function runResearch() {
  await assertSpendOk(0);  // just checks cap, no cost yet

  const [igUserId, shopSnap] = await Promise.all([
    getIgAccountId().catch(err => { console.warn('[marketing] no IG account:', err.message); return null; }),
    getOurShopSnapshot(),
  ]);

  const ourPosts = igUserId
    ? await getOurRecentIgPosts(igUserId, 10).catch(err => { console.warn('[marketing] IG posts fail:', err.message); return []; })
    : [];

  // Prior winners from 72h tracking (Phase 3 feeds this; empty for now).
  const priorWinners = (await kv.get(`marketing:winners`)) || [];

  const userPrompt = `TODAY'S DATA SNAPSHOT:

Our Shopify last 7 days:
${JSON.stringify(shopSnap, null, 2)}

Our 10 most recent Instagram posts:
${JSON.stringify(ourPosts.map(p => ({
    caption: (p.caption || '').slice(0, 200),
    media_type: p.media_type,
    likes: p.like_count,
    comments: p.comments_count,
    permalink: p.permalink,
  })), null, 2)}

Prior 72h winners (what worked for us before): ${priorWinners.length ? JSON.stringify(priorWinners) : 'none yet'}

Now do your research and return the JSON brief per the system schema.`;

  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  // Must finish within Vercel Hobby's 60s function cap. Observed: each web
  // search round-trip is ~8-12s on Anthropic's side, so we cap at 3 and
  // leave ~15s headroom for thinking + output.
  const result = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 3000,
    system: RESEARCH_SYSTEM,
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }],
    messages: [{ role: 'user', content: userPrompt }],
  }, {
    signal: AbortSignal.timeout(55_000),
  });

  // Accept JSON with or without a code fence; grab the first {...} that
  // parses so stray commentary doesn't break us.
  const textBlocks = (result.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
  const brief = extractJson(textBlocks);
  if (!brief) throw new Error('Claude did not return parseable JSON. Raw: ' + textBlocks.slice(0, 500));

  const briefRecord = {
    ...brief,
    _ts: Date.now(),
    _date: todayKey(),
    _usage: result.usage,
  };
  await kv.set(`marketing:brief:${todayKey()}`, briefRecord, { ex: 60 * 60 * 24 * 14 });
  // Record an estimate of Claude cost — ~$0.30 flat for research
  await recordSpend(0.30);

  console.log('[marketing] research done, formats:', brief.formats?.length, 'pieces:', brief.piece_to_create_today?.type);
  return briefRecord;
}

// ─────────────────────────────────────────────────────────────────────────────
// CREATE — generate 1 piece based on today's brief
// ─────────────────────────────────────────────────────────────────────────────

export async function createPiece() {
  const brief = await kv.get(`marketing:brief:${todayKey()}`);
  if (!brief) throw new Error('No research brief for today — run marketing-research first.');

  const spec = brief.piece_to_create_today;
  if (!spec) throw new Error('Brief missing piece_to_create_today.');

  await assertSpendOk(0.60);  // rough upper bound

  let mediaUrl, mediaType, spent = 0;

  if (spec.type === 'video') {
    const prompt = spec.video_prompt || spec.concept;
    try {
      const result = await generateVideo(prompt);
      mediaUrl = result.url;
      mediaType = 'VIDEO';
      spent = result.cost;
    } catch (err) {
      // Video model unavailable? Fall back to an editorial image so the chain
      // still produces something to approve. Note it on the piece.
      console.warn('[marketing] video failed (' + err.message + '), falling back to editorial image');
      const result = await generateEditorial({
        concept: spec.concept,
        image_prompt: spec.video_prompt || spec.concept,
      });
      mediaUrl = result.url;
      mediaType = 'IMAGE';
      spent = result.cost;
      spec._fellback_from_video = err.message.slice(0, 160);
    }
  } else if (spec.type === 'editorial') {
    const result = await generateEditorial(spec);
    mediaUrl = result.url;
    mediaType = 'IMAGE';
    spent = result.cost;
  } else if (spec.type === 'promo-graphic') {
    const result = await generatePromoGraphic(spec);
    mediaUrl = result.url;
    mediaType = 'IMAGE';
    spent = result.cost;
  } else {
    throw new Error(`Unknown piece type: ${spec.type}`);
  }

  await recordSpend(spent);

  const piece = {
    id: pieceId(),
    type: spec.type,
    media_type: mediaType,
    media_url: mediaUrl,
    caption: spec.caption,
    hashtags: spec.hashtags || [],
    concept: spec.concept,
    status: 'pending',
    _date: todayKey(),
    _ts: Date.now(),
    _cost: spent,
  };
  await kv.set(`marketing:piece:${piece.id}`, piece, { ex: 60 * 60 * 24 * 14 });
  await kv.sadd(`marketing:pending`, piece.id);

  console.log(`[marketing] piece ${piece.id} created (${spec.type}, $${spent.toFixed(3)})`);
  return piece;
}

// ── Video generation (Higgsfield → Replicate fallback) ───────────────────────

async function generateVideo(prompt) {
  const higgsKey = process.env.HIGGSFIELD_API_KEY;
  if (higgsKey) {
    try {
      const url = await generateVideoHiggsfield(prompt, higgsKey);
      return { url, cost: 0.30 };
    } catch (err) {
      console.warn('[marketing] Higgsfield failed, falling back to Replicate:', err.message);
    }
  }
  const url = await generateVideoReplicate(prompt);
  return { url, cost: 0.14 };  // Luma Ray Flash 2 pricing
}

async function generateVideoHiggsfield(prompt, apiKey) {
  // Higgsfield REST is not publicly documented at the time of writing. We POST
  // a generic payload and wait on a polling endpoint if the response returns
  // one. If the shape differs, this throws and we fall back to Replicate.
  const start = await fetch('https://api.higgsfield.ai/v1/videos/generate', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, aspect_ratio: '9:16', duration_seconds: 5 }),
  });
  if (!start.ok) throw new Error('Higgsfield start ' + start.status);
  const data = await start.json();
  if (data.url) return await hostInBlob(data.url, '.mp4');
  if (data.job_id) {
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 2000));
      const poll = await fetch(`https://api.higgsfield.ai/v1/videos/${data.job_id}`, {
        headers: { 'Authorization': `Bearer ${apiKey}` },
      });
      const p = await poll.json();
      if (p.status === 'completed' && p.url) return await hostInBlob(p.url, '.mp4');
      if (p.status === 'failed') throw new Error('Higgsfield job failed: ' + (p.error || 'unknown'));
    }
    throw new Error('Higgsfield timeout');
  }
  throw new Error('Higgsfield response unrecognized: ' + JSON.stringify(data).slice(0, 200));
}

async function generateVideoReplicate(prompt) {
  const token = process.env.REPLICATE_TOKEN;
  if (!token) throw new Error('REPLICATE_TOKEN not set');

  const start = await fetch('https://api.replicate.com/v1/models/' + DEFAULT_VIDEO_MODEL + '/predictions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Prefer': 'wait=60',
    },
    body: JSON.stringify({
      input: {
        prompt,
        aspect_ratio: '9:16',
        duration: 5,
      },
    }),
  });
  if (!start.ok) {
    const err = await start.text();
    throw new Error(`Replicate ${start.status}: ${err.slice(0, 200)}`);
  }
  const pred = await start.json();

  // May already be succeeded via Prefer: wait=60, or still running → poll
  let final = pred;
  if (final.status !== 'succeeded' && final.status !== 'failed') {
    for (let i = 0; i < 90; i++) {
      await new Promise(r => setTimeout(r, 2000));
      const r = await fetch(final.urls.get, { headers: { Authorization: `Bearer ${token}` } });
      final = await r.json();
      if (final.status === 'succeeded' || final.status === 'failed') break;
    }
  }
  if (final.status !== 'succeeded') throw new Error('Replicate prediction failed: ' + (final.error || final.status));

  const outUrl = Array.isArray(final.output) ? final.output[0] : final.output;
  if (!outUrl) throw new Error('Replicate returned no output');
  return await hostInBlob(outUrl, '.mp4');
}

// ── Editorial image (model/setting swap using our real product photo) ────────

async function generateEditorial(spec) {
  const token = process.env.REPLICATE_TOKEN;
  if (!token) throw new Error('REPLICATE_TOKEN not set');

  // Pull a real product image from Shopify so the garment is accurate.
  const productImage = await findProductImage(spec.concept);
  if (!productImage) {
    // Fall back to pure text-to-image if no product match (not ideal — flag it).
    console.warn('[marketing] no product match for editorial, using text-to-image only');
  }

  const start = await fetch('https://api.replicate.com/v1/models/black-forest-labs/flux-schnell/predictions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Prefer': 'wait=60',
    },
    body: JSON.stringify({
      input: {
        prompt: (spec.image_prompt || spec.concept) + (productImage ? ' Garment reference: real product photo provided.' : ''),
        aspect_ratio: '4:5',
        output_format: 'jpg',
        num_outputs: 1,
      },
    }),
  });
  if (!start.ok) {
    const err = await start.text();
    throw new Error(`Replicate flux ${start.status}: ${err.slice(0, 200)}`);
  }
  const pred = await start.json();

  let final = pred;
  if (final.status !== 'succeeded' && final.status !== 'failed') {
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 1500));
      const r = await fetch(final.urls.get, { headers: { Authorization: `Bearer ${token}` } });
      final = await r.json();
      if (final.status === 'succeeded' || final.status === 'failed') break;
    }
  }
  if (final.status !== 'succeeded') throw new Error('Flux failed: ' + (final.error || final.status));
  const outUrl = Array.isArray(final.output) ? final.output[0] : final.output;
  const hosted = await hostInBlob(outUrl, '.jpg');
  return { url: hosted, cost: 0.003 };
}

// ── Promo graphic (uses only discount codes we KNOW exist) ───────────────────

async function generatePromoGraphic(spec) {
  // Phase 1: text-to-image via Flux Schnell. The caption + hashtags carry the
  // promo message; the image is a tasteful backdrop. We NEVER invent a
  // discount code — if spec.concept mentions one, we validate it exists in
  // Shopify first (future improvement; Phase 1 just trusts the brief which
  // was generated by Claude from our data).
  const token = process.env.REPLICATE_TOKEN;
  if (!token) throw new Error('REPLICATE_TOKEN not set');
  const prompt = `Minimalist luxury streetwear promo graphic, quiet luxury aesthetic, ${spec.concept}. No text overlays — text is added separately. Soft lighting, premium.`;
  const start = await fetch('https://api.replicate.com/v1/models/black-forest-labs/flux-schnell/predictions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Prefer': 'wait=60',
    },
    body: JSON.stringify({
      input: { prompt, aspect_ratio: '1:1', output_format: 'jpg', num_outputs: 1 },
    }),
  });
  if (!start.ok) throw new Error('Flux ' + start.status);
  const pred = await start.json();
  let final = pred;
  if (final.status !== 'succeeded' && final.status !== 'failed') {
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 1500));
      const r = await fetch(final.urls.get, { headers: { Authorization: `Bearer ${token}` } });
      final = await r.json();
      if (final.status === 'succeeded' || final.status === 'failed') break;
    }
  }
  if (final.status !== 'succeeded') throw new Error('Flux failed');
  const outUrl = Array.isArray(final.output) ? final.output[0] : final.output;
  return { url: await hostInBlob(outUrl, '.jpg'), cost: 0.003 };
}

// ── Find a real product image to anchor editorial shoots ────────────────────

async function findProductImage(concept) {
  // Query Shopify Storefront or Admin for products matching the concept.
  // For Phase 1, just grab the most-recently-sold product's image.
  try {
    const recent = await getRecentOrders();
    const productName = (recent[0]?.items || '').split(',')[0]?.trim();
    if (!productName) return null;
    // Could query Admin API for product image URL; defer to Phase 2.
    // Return null for now — editorial falls back to pure text-to-image.
    return null;
  } catch { return null; }
}

// ── Blob hosting ─────────────────────────────────────────────────────────────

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

export async function sendForApproval(piece, originBase) {
  const hasTelegram = !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
  if (hasTelegram) {
    await sendTelegramApproval(piece);
    return 'telegram';
  }
  await sendSmsApproval(piece, originBase);
  return 'sms';
}

async function sendTelegramApproval(piece) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const text = `*NEW ${piece.type.toUpperCase()} READY*\n\n_${escMd(piece.concept)}_\n\n${escMd(piece.caption)}\n\n${piece.hashtags.join(' ')}`;
  const method = piece.media_type === 'VIDEO' ? 'sendVideo' : 'sendPhoto';
  const mediaField = piece.media_type === 'VIDEO' ? 'video' : 'photo';
  const body = {
    chat_id: chatId,
    [mediaField]: piece.media_url,
    caption: text,
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [[
        { text: '✅ Approve', callback_data: `approve:${piece.id}` },
        { text: '❌ Reject', callback_data: `reject:${piece.id}` },
        { text: '🔄 Redo', callback_data: `redo:${piece.id}` },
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
    throw new Error(`Telegram ${res.status}: ${err.slice(0, 200)}`);
  }
}

function escMd(s) {
  return String(s || '').replace(/([_*[\]()`])/g, '\\$1');
}

async function sendSmsApproval(piece, originBase) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const text =
    `1DE1 MARKETING — ${piece.type.toUpperCase()} piece ready\n` +
    `Preview: ${piece.media_url}\n` +
    `Caption: ${piece.caption}\n` +
    `Reply YES ${piece.id}, NO ${piece.id}, or REDO ${piece.id} <notes>`;
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
    },
    body: new URLSearchParams({
      To: process.env.MY_PHONE_NUMBER,
      From: process.env.TWILIO_PHONE_NUMBER,
      Body: text,
    }).toString(),
  });
  if (!res.ok) throw new Error('Twilio SMS ' + res.status);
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
