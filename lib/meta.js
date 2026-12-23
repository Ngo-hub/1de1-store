import { randomInt } from 'crypto';

const BASE = 'https://graph.facebook.com/v20.0';

function accountId() {
  const id = process.env.META_AD_ACCOUNT_ID || '';
  return id.startsWith('act_') ? id : `act_${id}`;
}

const FIELDS = [
  'campaign_name', 'campaign_id',
  'adset_name', 'adset_id',
  'ad_name', 'ad_id',
  'spend', 'impressions', 'clicks', 'ctr', 'cpc',
  'actions', 'action_values', 'purchase_roas',
].join(',');

function findAction(arr = [], types) {
  for (const t of types) {
    const found = arr.find(a => a.action_type === t);
    if (found) return parseFloat(found.value || 0);
  }
  return 0;
}

const PURCHASE_TYPES = ['purchase', 'offsite_conversion.fb_pixel_purchase'];

function mapInsight(raw) {
  const spend = parseFloat(raw.spend || 0);
  const purchaseValue = findAction(raw.action_values, PURCHASE_TYPES);
  const purchases = findAction(raw.actions, PURCHASE_TYPES);
  const roas = spend > 0 ? parseFloat((purchaseValue / spend).toFixed(2)) : 0;

  return {
    campaign_name: raw.campaign_name || '',
    campaign_id: raw.campaign_id || '',
    adset_name: raw.adset_name || '',
    adset_id: raw.adset_id || '',
    ad_name: raw.ad_name || '',
    ad_id: raw.ad_id || '',
    spend: parseFloat(spend.toFixed(2)),
    impressions: parseInt(raw.impressions || 0, 10),
    clicks: parseInt(raw.clicks || 0, 10),
    ctr: raw.ctr ? parseFloat(raw.ctr).toFixed(2) + '%' : '0.00%',
    cpc: parseFloat(raw.cpc || 0).toFixed(2),
    purchases,
    purchase_value: parseFloat(purchaseValue.toFixed(2)),
    roas,
  };
}

const DATE_PRESETS = {
  today: 'today',
  yesterday: 'yesterday',
  '7d': 'last_7d',
};

export async function getAdInsights(period) {
  const datePreset = DATE_PRESETS[period];
  if (!datePreset) throw new Error(`Unknown period: ${period}`);

  const params = new URLSearchParams({
    access_token: process.env.META_ACCESS_TOKEN,
    fields: FIELDS,
    date_preset: datePreset,
    level: 'ad',
    limit: '500',
  });

  const res = await fetch(`${BASE}/${accountId()}/insights?${params}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Meta API ${res.status}: ${JSON.stringify(err)}`);
  }

  const body = await res.json();
  return (body.data || []).map(mapInsight);
}

export function summarizeAdInsights(insights) {
  if (!insights.length) {
    return { totalSpend: 0, totalPurchases: 0, totalRevenue: 0, roas: 0, totalClicks: 0, totalImpressions: 0 };
  }

  const totalSpend = insights.reduce((s, i) => s + i.spend, 0);
  const totalPurchases = insights.reduce((s, i) => s + i.purchases, 0);
  const totalRevenue = insights.reduce((s, i) => s + i.purchase_value, 0);
  const totalClicks = insights.reduce((s, i) => s + i.clicks, 0);
  const totalImpressions = insights.reduce((s, i) => s + i.impressions, 0);
  const roas = totalSpend > 0 ? parseFloat((totalRevenue / totalSpend).toFixed(2)) : 0;

  return {
    totalSpend: parseFloat(totalSpend.toFixed(2)),
    totalPurchases,
    totalRevenue: parseFloat(totalRevenue.toFixed(2)),
    roas,
    totalClicks,
    totalImpressions,
  };
}

// ── Giveaway picker ───────────────────────────────────────────────────────────

async function metaGet(url) {
  const res = await fetch(url);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Meta API ${res.status}: ${JSON.stringify(err)}`);
  }
  return res.json();
}

async function getIgAccountId() {
  const data = await metaGet(
    `${BASE}/me/accounts?fields=instagram_business_account&access_token=${process.env.META_ACCESS_TOKEN}`
  );
  for (const page of data.data || []) {
    if (page.instagram_business_account?.id) return page.instagram_business_account.id;
  }
  throw new Error('No Instagram business account linked to this Facebook page');
}

async function getIgUsername(igUserId) {
  const data = await metaGet(
    `${BASE}/${igUserId}?fields=username&access_token=${process.env.META_ACCESS_TOKEN}`
  );
  return (data.username || '').toLowerCase();
}

async function getLatestIgPost(igUserId) {
  const data = await metaGet(
    `${BASE}/${igUserId}/media?fields=id,permalink&limit=1&access_token=${process.env.META_ACCESS_TOKEN}`
  );
  if (!data.data?.[0]) throw new Error('No Instagram posts found');
  return data.data[0];
}

async function findIgPostByUrl(igUserId, targetUrl) {
  const target = targetUrl.replace(/\/$/, '').toLowerCase();
  let url = `${BASE}/${igUserId}/media?fields=id,permalink&limit=50&access_token=${process.env.META_ACCESS_TOKEN}`;
  let fetched = 0;

  while (url && fetched < 500) {
    const data = await metaGet(url);
    for (const post of data.data || []) {
      if (post.permalink.replace(/\/$/, '').toLowerCase() === target) return post;
    }
    fetched += (data.data || []).length;
    url = data.paging?.next || null;
  }
  throw new Error(`Post not found: ${targetUrl}`);
}

async function fetchAllIgComments(mediaId) {
  const comments = [];
  let url = `${BASE}/${mediaId}/comments?fields=username,text&limit=50&access_token=${process.env.META_ACCESS_TOKEN}`;
  let pages = 0;

  while (url && pages < 100) {
    const data = await metaGet(url);
    comments.push(...(data.data || []));
    url = data.paging?.next || null;
    pages++;
  }
  return comments;
}

export async function pickGiveawayWinner({ postUrl = null, requireTag = false } = {}) {
  const igUserId = await getIgAccountId();

  const [ownUsername, post] = await Promise.all([
    getIgUsername(igUserId),
    postUrl ? findIgPostByUrl(igUserId, postUrl) : getLatestIgPost(igUserId),
  ]);

  const allComments = await fetchAllIgComments(post.id);

  const seen = new Set();
  const entries = [];

  for (const c of allComments) {
    const uLower = (c.username || '').toLowerCase();
    if (!uLower) continue;
    if (uLower === ownUsername) continue;
    if (seen.has(uLower)) continue;
    if (requireTag && !/@\w/.test(c.text || '')) continue;
    seen.add(uLower);
    entries.push({ username: c.username, comment: c.text || '' });
  }

  if (entries.length === 0) throw new Error('No valid entries found');

  const winner = entries[randomInt(0, entries.length)];

  return {
    winner: winner.username,
    comment: winner.comment,
    total_entries: entries.length,
    post_url: post.permalink,
    post_id: post.id,
  };
}
