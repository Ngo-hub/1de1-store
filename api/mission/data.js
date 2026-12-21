import { getSalesSummary } from '../../lib/shopify.js';
import { getAdInsights, summarizeAdInsights } from '../../lib/meta.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).end();

  const auth = req.headers['authorization'] || '';
  const passcode = auth.startsWith('Bearer ') ? auth.slice(7) : (req.query?.p || '');

  if (!passcode || passcode !== process.env.OPERATOR_PASSCODE) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const [sales, ads] = await Promise.all([
      getSalesSummary('today'),
      getAdInsights('today'),
    ]);

    return res.status(200).json({
      sales,
      ads,
      adSummary: summarizeAdInsights(ads),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
