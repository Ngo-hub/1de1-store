import { createHmac } from 'crypto';

const SHOP = '1de1.myshopify.com';
const API_VERSION = '2026-10';
const GQL = `https://${SHOP}/admin/api/${API_VERSION}/graphql.json`;
const TOKEN_URL = `https://${SHOP}/admin/oauth/access_token`;

let _cache = { token: null, expiresAt: 0 };

async function getToken() {
  if (_cache.token && Date.now() < _cache.expiresAt) return _cache.token;

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: process.env.SHOPIFY_CLIENT_ID,
      client_secret: process.env.SHOPIFY_CLIENT_SECRET,
      grant_type: 'client_credentials',
    }),
  });

  const data = await res.json();

  if (!res.ok) {
    if (
      data?.error === 'shop_not_permitted' ||
      JSON.stringify(data).includes('shop_not_permitted')
    ) {
      throw new Error(
        'SHOP_NOT_PERMITTED: The app is not permitted to access this shop. ' +
        'Verify SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET and that the app is installed on 1de1.myshopify.com.'
      );
    }
    throw new Error(`Shopify token error ${res.status}: ${JSON.stringify(data)}`);
  }

  _cache = { token: data.access_token, expiresAt: Date.now() + 23 * 60 * 60 * 1000 };
  return _cache.token;
}

async function gql(query, variables = {}) {
  const token = await getToken();
  const res = await fetch(GQL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': token,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) throw new Error(`Shopify GQL HTTP ${res.status}`);
  const { data, errors } = await res.json();
  if (errors?.length) throw new Error(`Shopify GQL: ${JSON.stringify(errors)}`);
  return data;
}

function iso(d) {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function getRange(period) {
  const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

  switch (period) {
    case 'today':
      return { start: iso(today), end: iso(now), label: 'Today' };
    case 'yesterday': {
      const s = new Date(today);
      s.setUTCDate(s.getUTCDate() - 1);
      const e = new Date(s);
      e.setUTCHours(23, 59, 59, 999);
      return { start: iso(s), end: iso(e), label: 'Yesterday' };
    }
    case '7d': {
      const s = new Date(today);
      s.setUTCDate(s.getUTCDate() - 7);
      return { start: iso(s), end: iso(now), label: 'Last 7 days' };
    }
    case '30d': {
      const s = new Date(today);
      s.setUTCDate(s.getUTCDate() - 30);
      return { start: iso(s), end: iso(now), label: 'Last 30 days' };
    }
    case 'month': {
      const s = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      return { start: iso(s), end: iso(now), label: 'This month' };
    }
    default:
      throw new Error(`Unknown period: ${period}`);
  }
}

// ── Product lookup for marketing team (reference-image source) ──────────────

const PRODUCTS_SEARCH_Q = `
query SearchProducts($q: String!) {
  products(first: 5, query: $q) {
    edges {
      node {
        id
        title
        handle
        featuredImage { url altText }
        images(first: 3) { edges { node { url altText } } }
      }
    }
  }
}`;

export async function findProductImage(nameOrQuery) {
  if (!nameOrQuery) return null;
  const query = `title:*${nameOrQuery.replace(/[*"]/g, '').slice(0, 80)}*`;
  try {
    const data = await gql(PRODUCTS_SEARCH_Q, { q: query });
    const edges = data.products?.edges || [];
    if (!edges.length) return null;
    // Prefer featured image, else first image.
    for (const { node } of edges) {
      const url = node.featuredImage?.url || node.images?.edges?.[0]?.node?.url;
      if (url) return { title: node.title, handle: node.handle, image_url: url };
    }
    return null;
  } catch (err) {
    console.warn('[shopify] findProductImage failed:', err.message);
    return null;
  }
}

const ORDERS_Q = `
query GetOrders($q: String!) {
  orders(first: 250, query: $q, sortKey: CREATED_AT, reverse: true) {
    edges {
      node {
        id
        name
        createdAt
        totalPriceSet { shopMoney { amount currencyCode } }
        lineItems(first: 10) {
          edges {
            node {
              name
              quantity
              originalTotalSet { shopMoney { amount } }
            }
          }
        }
      }
    }
  }
}`;

export async function getSalesSummary(period) {
  const { start, end, label } = getRange(period);
  const q = `created_at:>='${start}' created_at:<='${end}'`;
  const data = await gql(ORDERS_Q, { q });

  const orders = data.orders.edges.map(e => e.node);
  const revenue = orders.reduce((s, o) => s + parseFloat(o.totalPriceSet.shopMoney.amount), 0);
  const currency = orders[0]?.totalPriceSet.shopMoney.currencyCode ?? 'USD';

  return {
    period: label,
    revenue: parseFloat(revenue.toFixed(2)),
    orders: orders.length,
    aov: orders.length > 0 ? parseFloat((revenue / orders.length).toFixed(2)) : 0,
    currency,
  };
}

export async function getRecentOrders() {
  const data = await gql(ORDERS_Q, { q: '' });
  return data.orders.edges.slice(0, 10).map(({ node: o }) => ({
    id: o.name,
    date: o.createdAt,
    total: parseFloat(o.totalPriceSet.shopMoney.amount),
    items: o.lineItems.edges.map(li => `${li.node.name} x${li.node.quantity}`).join(', '),
  }));
}

export async function getTopProducts(period = '30d') {
  const { start, end } = getRange(period);
  const q = `created_at:>='${start}' created_at:<='${end}'`;
  const data = await gql(ORDERS_Q, { q });

  const totals = {};
  for (const { node: order } of data.orders.edges) {
    for (const { node: li } of order.lineItems.edges) {
      if (!totals[li.name]) totals[li.name] = { units: 0, revenue: 0 };
      totals[li.name].units += li.quantity;
      totals[li.name].revenue += parseFloat(li.originalTotalSet.shopMoney.amount);
    }
  }

  return Object.entries(totals)
    .sort((a, b) => b[1].revenue - a[1].revenue)
    .slice(0, 5)
    .map(([name, v]) => ({
      name,
      units: v.units,
      revenue: parseFloat(v.revenue.toFixed(2)),
    }));
}

export function verifyShopifyHmac(rawBody, signature) {
  const secret = process.env.SHOPIFY_CLIENT_SECRET;
  const computed = createHmac('sha256', secret).update(rawBody).digest('base64');
  return computed === signature;
}

// ── Compat exports for lib/tools.js ─────────────────────────────────────────

export function shopifyReady() {
  return !!(process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET);
}

export async function getVitals(range = 'today') {
  if (!shopifyReady()) return { linked: false };
  const period = range === 'week' ? '7d' : 'today';
  const [summary, products] = await Promise.all([
    getSalesSummary(period),
    getTopProducts(period),
  ]);
  return {
    linked: true,
    range,
    revenue: summary.revenue,
    orders: summary.orders,
    aov: summary.aov,
    topProduct: products[0]?.name || null,
  };
}

export async function listOrders(status = 'any') {
  if (!shopifyReady()) return { linked: false };
  const q = status === 'unfulfilled' ? 'fulfillment_status:unfulfilled' : '';
  const data = await gql(ORDERS_Q, { q });
  return {
    linked: true,
    orders: data.orders.edges.slice(0, 15).map(({ node: o }) => ({
      name: o.name,
      total: o.totalPriceSet?.shopMoney?.amount,
      at: o.createdAt,
    })),
  };
}

export async function getInventory(threshold = 3) {
  if (!shopifyReady()) return { linked: false };
  const data = await gql(`
    query {
      productVariants(first: 100) {
        edges { node { title inventoryQuantity product { title } } }
      }
    }
  `);
  const low = data.productVariants.edges
    .map(e => e.node)
    .filter(v => typeof v.inventoryQuantity === 'number' && v.inventoryQuantity <= threshold)
    .map(v => ({ product: v.product.title, variant: v.title, qty: v.inventoryQuantity }));
  return { linked: true, threshold, low };
}

export async function createDiscount(percent, code, reason) {
  if (!shopifyReady()) return { linked: false };
  const endsAt = new Date(Date.now() + 7 * 86400000).toISOString();
  const data = await gql(`
    mutation($b: DiscountCodeBasicInput!) {
      discountCodeBasicCreate(basicCodeDiscount: $b) {
        codeDiscountNode { id }
        userErrors { field message }
      }
    }
  `, {
    b: {
      title: `NGO ${code} (${reason || 'operator'})`,
      code,
      startsAt: new Date().toISOString(),
      endsAt,
      usageLimit: 1,
      appliesOncePerCustomer: true,
      customerSelection: { all: true },
      customerGets: { value: { percentage: percent / 100 }, items: { all: true } },
    },
  });
  const errs = data.discountCodeBasicCreate?.userErrors || [];
  if (errs.length) return { ok: false, errors: errs };
  return { ok: true, code, percent, endsAt };
}

// List currently-active discount codes (percentage or amount-off). Used by
// the marketing agent to gate "promo" ideas: never suggest a promo that
// we can't actually honour.
export async function listActiveDiscountCodes() {
  if (!shopifyReady()) return [];
  const now = new Date().toISOString();
  const data = await gql(`
    query($q: String!) {
      codeDiscountNodes(first: 20, query: $q) {
        edges {
          node {
            codeDiscount {
              __typename
              ... on DiscountCodeBasic {
                title
                status
                startsAt
                endsAt
                codes(first: 1) { edges { node { code } } }
              }
              ... on DiscountCodeBxgy {
                title
                status
                startsAt
                endsAt
                codes(first: 1) { edges { node { code } } }
              }
              ... on DiscountCodeFreeShipping {
                title
                status
                startsAt
                endsAt
                codes(first: 1) { edges { node { code } } }
              }
            }
          }
        }
      }
    }
  `, { q: 'status:active' }).catch(() => ({ codeDiscountNodes: { edges: [] } }));

  const out = [];
  for (const edge of data.codeDiscountNodes?.edges || []) {
    const d = edge.node?.codeDiscount;
    if (!d) continue;
    if (d.status && d.status !== 'ACTIVE') continue;
    if (d.endsAt && new Date(d.endsAt) < new Date()) continue;
    if (d.startsAt && new Date(d.startsAt) > new Date()) continue;
    const code = d.codes?.edges?.[0]?.node?.code;
    if (!code) continue;
    out.push({ code, title: d.title || null, kind: d.__typename, endsAt: d.endsAt || null });
  }
  return out;
}

// ── Webhook / setup ───────────────────────────────────────────────────────────

export async function registerOrdersWebhook(webhookUrl) {
  const data = await gql(`
    mutation CreateWebhook($callbackUrl: URL!, $topic: WebhookSubscriptionTopic!) {
      webhookSubscriptionCreate(topic: $topic, webhookSubscription: { callbackUrl: $callbackUrl, format: JSON }) {
        webhookSubscription {
          id
          topic
          endpoint { ... on WebhookHttpEndpoint { callbackUrl } }
        }
        userErrors { field message }
      }
    }
  `, { callbackUrl: webhookUrl, topic: 'ORDERS_CREATE' });

  const errs = data.webhookSubscriptionCreate?.userErrors || [];
  if (errs.length) throw new Error(`Webhook registration failed: ${JSON.stringify(errs)}`);
  return data.webhookSubscriptionCreate.webhookSubscription;
}
