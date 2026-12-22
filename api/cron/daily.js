export const config = { maxDuration: 60 };

import { getSalesSummary, registerOrdersWebhook } from '../../lib/shopify.js';
import { getAdInsights, summarizeAdInsights } from '../../lib/meta.js';

const SID = () => process.env.TWILIO_ACCOUNT_SID;
const AUTH = () => process.env.TWILIO_AUTH_TOKEN;

function xmlEsc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function sendSms(body) {
  const res = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${SID()}/Messages.json`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'Basic ' + Buffer.from(`${SID()}:${AUTH()}`).toString('base64'),
      },
      body: new URLSearchParams({
        To: process.env.MY_PHONE_NUMBER,
        From: process.env.TWILIO_PHONE_NUMBER,
        Body: body,
      }).toString(),
    }
  );
  if (!res.ok) throw new Error(`Twilio SMS ${res.status}`);
}

async function makeCall(twimlXml) {
  const res = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${SID()}/Calls.json`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'Basic ' + Buffer.from(`${SID()}:${AUTH()}`).toString('base64'),
      },
      body: new URLSearchParams({
        To: process.env.MY_PHONE_NUMBER,
        From: process.env.TWILIO_PHONE_NUMBER,
        Twiml: twimlXml,
      }).toString(),
    }
  );
  if (!res.ok) throw new Error(`Twilio call ${res.status}`);
}

function isQuietHours() {
  // 10pm–8am Eastern (UTC-5 winter / UTC-4 summer)
  // Use UTC-5 (conservative) — cron fires at 13:00 UTC = 8am ET, boundary case = not quiet
  const etHour = new Date(Date.now() - 5 * 60 * 60 * 1000).getUTCHours();
  return etHour >= 22 || etHour < 8;
}

function checkPasscode(req) {
  const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const qp = (req.query.p || '').trim();
  const passcode = process.env.OPERATOR_PASSCODE || '';
  return passcode && (auth === passcode || qp === passcode);
}

// ── Mission Control data endpoint ─────────────────────────────────────────────

async function handleData(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });

  try {
    const [sales, ads] = await Promise.all([
      getSalesSummary('today'),
      getAdInsights('today'),
    ]);
    const adSummary = summarizeAdInsights(ads);
    return res.status(200).json({ sales, ads, adSummary });
  } catch (err) {
    console.error('[cron/daily] data error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}

// ── Webhook registration ───────────────────────────────────────────────────────

async function handleRegisterWebhook(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });

  try {
    const proto = req.headers['x-forwarded-proto'] || 'https';
    const host = req.headers['host'];
    const webhookUrl = `${proto}://${host}/api/webhook/shopify`;

    const webhook = await registerOrdersWebhook(webhookUrl);
    return res.status(200).json({ ok: true, webhook });
  } catch (err) {
    console.error('[cron/daily] register-webhook error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}

// ── Daily cron ─────────────────────────────────────────────────────────────────

export default async function handler(req, res) {
  const { action } = req.query;

  if (action === 'data') return handleData(req, res);
  if (action === 'register-webhook') return handleRegisterWebhook(req, res);

  // Vercel cron sends GET; allow POST for manual testing
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).end();

  const log = { brief: null, alert: null, errors: [] };

  // ── 1. Morning brief ──────────────────────────────────────────────────
  try {
    const [sales, ads] = await Promise.all([
      getSalesSummary('yesterday'),
      getAdInsights('yesterday'),
    ]);

    const summary = summarizeAdInsights(ads);
    const topAd = [...ads].sort((a, b) => b.roas - a.roas)[0];

    let msg = `1DE1 Morning Brief\n`;
    msg += `Yesterday: $${sales.revenue} · ${sales.orders} order${sales.orders !== 1 ? 's' : ''} · AOV $${sales.aov}\n`;
    msg += `Ads: $${summary.totalSpend} spent · ${summary.totalPurchases} purchases · ROAS ${summary.roas}x`;
    if (topAd?.ad_name) msg += `\nTop: "${topAd.ad_name}" ROAS ${topAd.roas}x`;

    await sendSms(msg);
    log.brief = 'sent';
  } catch (err) {
    console.error('[cron/daily] brief error:', err.message);
    log.errors.push(`brief: ${err.message}`);
  }

  // ── 2. Ad performance check ───────────────────────────────────────────
  try {
    const [adsYesterday, ads7d] = await Promise.all([
      getAdInsights('yesterday'),
      getAdInsights('7d'),
    ]);

    const summary = summarizeAdInsights(adsYesterday);
    const alerts = [];

    // Spend > $25 with zero purchases
    if (summary.totalSpend > 25 && summary.totalPurchases === 0) {
      alerts.push(`Spent $${summary.totalSpend} yesterday with zero purchases.`);
    }

    // Per-ad ROAS dropped >50% vs 7-day average
    const map7d = {};
    for (const ad of ads7d) {
      if (ad.ad_id) map7d[ad.ad_id] = ad;
    }

    for (const ad of adsYesterday) {
      if (!ad.ad_id) continue;
      const baseline = map7d[ad.ad_id]?.roas ?? 0;
      if (baseline > 0 && ad.roas < baseline * 0.5) {
        const drop = Math.round((1 - ad.roas / baseline) * 100);
        alerts.push(`"${ad.ad_name}" ROAS: ${ad.roas}x vs ${baseline}x baseline (${drop}% drop).`);
      }
    }

    if (alerts.length > 0) {
      const alertText = `1DE1 Ad Alert: ${alerts.join(' ')}`;

      if (isQuietHours()) {
        await sendSms(alertText);
        log.alert = 'sms';
      } else {
        const twimlXml = `<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="man">${xmlEsc(alertText)}</Say></Response>`;
        await makeCall(twimlXml);
        log.alert = 'call';
      }
    } else {
      log.alert = 'no-alert';
    }
  } catch (err) {
    console.error('[cron/daily] ad-check error:', err.message);
    log.errors.push(`ad-check: ${err.message}`);
  }

  return res.status(200).json(log);
}
