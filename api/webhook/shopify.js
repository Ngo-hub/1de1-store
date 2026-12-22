export const config = { maxDuration: 15 };

import { verifyShopifyHmac, getSalesSummary } from '../../lib/shopify.js';

export const config = { api: { bodyParser: false } };

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function sendSms(body) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const res = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
      },
      body: new URLSearchParams({
        To: process.env.MY_PHONE_NUMBER,
        From: process.env.TWILIO_PHONE_NUMBER,
        Body: body,
      }).toString(),
    }
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Twilio SMS ${res.status}: ${JSON.stringify(err)}`);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const rawBody = await readRawBody(req);
  const signature = req.headers['x-shopify-hmac-sha256'] || '';

  if (!verifyShopifyHmac(rawBody, signature)) {
    return res.status(401).json({ error: 'Invalid HMAC' });
  }

  let order;
  try {
    order = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Invalid JSON' });
  }

  const orderName = order.name || '#????';
  const total = parseFloat(order.total_price || 0).toFixed(2);
  const currency = order.currency || 'USD';
  const items = (order.line_items || [])
    .map(li => `${li.name}${li.quantity > 1 ? ` x${li.quantity}` : ''}`)
    .join(', ') || 'Unknown item';

  let todayLine = '';
  try {
    const summary = await getSalesSummary('today');
    todayLine = `\nToday: $${summary.revenue} · ${summary.orders} order${summary.orders !== 1 ? 's' : ''}`;
  } catch {
    // non-fatal
  }

  const msg = `1DE1 ${orderName}: ${items} — $${total} ${currency}${todayLine}`;

  try {
    await sendSms(msg);
  } catch (err) {
    console.error('[webhook/shopify] SMS failed:', err.message);
  }

  return res.status(200).json({ ok: true });
}
