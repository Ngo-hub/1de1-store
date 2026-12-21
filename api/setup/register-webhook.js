import { registerOrdersWebhook } from '../../lib/shopify.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).end();

  const auth = req.headers['authorization'] || '';
  const passcode = auth.startsWith('Bearer ') ? auth.slice(7) : (req.query?.p || '');

  if (!passcode || passcode !== process.env.OPERATOR_PASSCODE) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['host'];
  const webhookUrl = `${proto}://${host}/api/webhook/shopify`;

  try {
    const webhook = await registerOrdersWebhook(webhookUrl);
    return res.status(200).json({ ok: true, webhook });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
