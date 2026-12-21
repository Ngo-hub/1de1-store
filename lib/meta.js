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
  '7d': 'last_7_days',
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
