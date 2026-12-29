export const config = { maxDuration: 60 };

import { getSalesSummary, getTopProducts, getRecentOrders, registerOrdersWebhook } from '../../lib/shopify.js';
import { getAdInsights, summarizeAdInsights, pickGiveawayWinner } from '../../lib/meta.js';
import {
  runResearch,
  runResearchTopic,
  runResearchSynth,
  chooseTodaysTopics,
  getTopicsForToday,
  allTopicKeys,
  sendIdeaCards,
  startJarvisPath,
  startShootPath,
  skipIdea,
  sendPreview,
  postApprovedPiece,
  checkMetaScopes,
  getPiece,
  getIdea,
  getTodaysReport,
  sendResearchReportToTelegram,
  telegramRegisterWebhook,
} from '../../lib/marketing.js';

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

function elevenKey() {
  return process.env.ELEVENLABS_API_KEY || process.env.ELEVEN_API_KEY || '';
}

async function makeAlertCall(alertText) {
  const agentId     = process.env.ELEVENLABS_AGENT_ID;
  const phoneNumId  = process.env.ELEVENLABS_PHONE_NUMBER_ID;
  const apiKey      = elevenKey();

  if (agentId && phoneNumId && apiKey) {
    const res = await fetch('https://api.elevenlabs.io/v1/convai/twilio/outbound-call', {
      method: 'POST',
      headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent_id: agentId,
        agent_phone_number_id: phoneNumId,
        to_number: process.env.MY_PHONE_NUMBER,
        conversation_initiation_client_data: {
          conversation_config_override: {
            agent: { first_message: `Jarvis here. Ad alert — ${alertText}` },
          },
        },
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(`ElevenLabs call ${res.status}: ${JSON.stringify(err)}`);
    }
    return;
  }

  // Fallback: Twilio TTS call if ElevenLabs vars not set
  const twimlXml = `<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="man">${xmlEsc(alertText)}</Say></Response>`;
  const twRes = await fetch(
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
  if (!twRes.ok) throw new Error(`Twilio call ${twRes.status}`);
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

// ── HUD data (everything the Voice Link HUD needs in one call) ────────────────

async function handleHudData(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });

  const shopifyStart = Date.now();
  const metaStart = Date.now();

  const [salesTodayR, salesMonthR, adsR, ordersR] = await Promise.allSettled([
    getSalesSummary('today'),
    getSalesSummary('month'),
    getAdInsights('today'),
    getRecentOrders(),
  ]);

  const sales = salesTodayR.status === 'fulfilled' ? salesTodayR.value : null;
  const salesMonth = salesMonthR.status === 'fulfilled' ? salesMonthR.value : null;
  const ads = adsR.status === 'fulfilled' ? adsR.value : [];
  const recentOrders = ordersR.status === 'fulfilled' ? ordersR.value : [];
  const adSummary = summarizeAdInsights(ads);

  const monthlyGoal = parseFloat(process.env.SALES_GOAL_MONTHLY || '10000') || 10000;
  const now = new Date();
  const daysInMonth = new Date(now.getUTCFullYear(), now.getUTCMonth() + 1, 0).getUTCDate();
  const dayOfMonth = now.getUTCDate();
  const dailyTarget = parseFloat((monthlyGoal / daysInMonth).toFixed(2));

  const agents = {
    jarvis: !!(process.env.ELEVENLABS_AGENT_ID && elevenKey()),
    ads: true,
    marketing: !!(process.env.ANTHROPIC_API_KEY && process.env.KV_REST_API_URL && process.env.BLOB_READ_WRITE_TOKEN),
  };

  // Today's marketing research report (if any) for the Mission Control panel.
  // Null if we haven't run research today — the panel hides itself.
  let marketing = null;
  try {
    const todaysReport = await getTodaysReport();
    if (todaysReport?.md) {
      marketing = { todays_report_md: todaysReport.md, todays_report_ts: todaysReport._ts };
    }
  } catch (err) {
    console.warn('[cron/daily] hud-data marketing read failed:', err.message);
  }

  return res.status(200).json({
    sales,
    salesMonth,
    adSummary,
    ads,
    recentOrders,
    goal: { monthly: monthlyGoal, daysInMonth, dayOfMonth, dailyTarget },
    agents,
    marketing,
    timings: {
      shopifyMs: salesTodayR.status === 'fulfilled' ? Date.now() - shopifyStart : null,
      metaMs: adsR.status === 'fulfilled' ? Date.now() - metaStart : null,
    },
    errors: {
      shopify: salesTodayR.status === 'rejected' ? salesTodayR.reason?.message : null,
      shopifyMonth: salesMonthR.status === 'rejected' ? salesMonthR.reason?.message : null,
      meta: adsR.status === 'rejected' ? adsR.reason?.message : null,
    },
    syncedAt: Date.now(),
  });
}

// ── Agent config for the ElevenLabs embeddable widget ────────────────────────
//
// The agent is configured as public (auth off) with 1de1.shop in the Allowed
// Origins list, so the <elevenlabs-convai> widget only needs the agent_id —
// no signed URL or conversation token required.

async function handleVoiceToken(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });

  const agentId = process.env.ELEVENLABS_AGENT_ID || '';
  if (!agentId) {
    return res.status(503).json({ error: 'config', detail: 'ELEVENLABS_AGENT_ID is not set in Vercel env vars' });
  }

  return res.status(200).json({ agentId });
}

// ── Voice diagnostics (verify key scope, agent, signed URL) ───────────────────

async function handleVoiceDiag(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });

  const agentId = process.env.ELEVENLABS_AGENT_ID || '';
  const apiKey = elevenKey();

  const env = {
    agentIdSet: !!agentId,
    agentIdPrefix: agentId ? agentId.slice(0, 10) + '…' : null,
    apiKeySet: !!apiKey,
    apiKeyPrefix: apiKey ? apiKey.slice(0, 10) + '…' : null,
  };

  if (!agentId || !apiKey) {
    return res.status(200).json({ env, checks: null, hint: 'Missing env vars — nothing to probe.' });
  }

  async function probe(url, label) {
    try {
      const r = await fetch(url, { headers: { 'xi-api-key': apiKey } });
      let body = '';
      try { body = (await r.text()).slice(0, 400); } catch {}
      let parsed = null;
      try { parsed = JSON.parse(body); } catch {}
      return { label, status: r.status, ok: r.ok, body: parsed || body };
    } catch (err) {
      return { label, status: null, ok: false, error: err.message };
    }
  }

  const [user, agent, signed] = await Promise.all([
    probe('https://api.elevenlabs.io/v1/user', 'user (key-works)'),
    probe(`https://api.elevenlabs.io/v1/convai/agents/${encodeURIComponent(agentId)}`, 'agent (key-has-convai-scope)'),
    probe(`https://api.elevenlabs.io/v1/convai/conversation/get_signed_url?agent_id=${encodeURIComponent(agentId)}`, 'signed-url'),
  ]);

  // Build a plain-language verdict.
  const verdicts = [];
  if (!user.ok)   verdicts.push('API key itself failed on /v1/user — key is invalid or revoked.');
  else            verdicts.push('API key works (base auth OK).');
  if (user.ok && !agent.ok) {
    if (agent.status === 401 || agent.status === 403) verdicts.push('Key lacks Conversational AI / Agents permission — regenerate the key with convai_read + convai_write scopes.');
    else if (agent.status === 404) verdicts.push('Agent not found — ELEVENLABS_AGENT_ID does not match any agent on this account.');
    else verdicts.push(`Agent fetch returned ${agent.status}.`);
  }
  if (agent.ok && !signed.ok) {
    verdicts.push(`Signed URL fetch returned ${signed.status} — agent exists but cannot mint a signed URL (check agent's "Requires auth" setting & allowed origins).`);
  }
  if (signed.ok) verdicts.push('Signed URL fetch OK.');

  return res.status(200).json({ env, checks: { user, agent, signed }, verdicts });
}

// ── ElevenLabs agent snapshot ─────────────────────────────────────────────────

function normalizePhone(raw) {
  const digits = (raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return raw || '';
}

async function handleAgentSnapshot(req, res) {
  const secret = process.env.JARVIS_TOOL_SECRET || '';
  const provided = req.headers['x-jarvis-secret'] || '';
  if (!secret || provided !== secret) return res.status(403).json({ error: 'forbidden' });

  if (req.query.caller) {
    const caller = normalizePhone(req.query.caller);
    const owner  = normalizePhone(process.env.MY_PHONE_NUMBER);
    if (caller !== owner) return res.status(403).json({ error: 'forbidden' });
  }

  try {
    const [
      salesToday, salesYest, sales7d,
      products7d,
      adsToday, ads7d,
    ] = await Promise.all([
      getSalesSummary('today'),
      getSalesSummary('yesterday'),
      getSalesSummary('7d'),
      getTopProducts('7d'),
      getAdInsights('today'),
      getAdInsights('7d'),
    ]);

    const sumToday = summarizeAdInsights(adsToday);
    const sum7d   = summarizeAdInsights(ads7d);

    const ranked = [...adsToday].filter(a => a.spend > 0).sort((a, b) => b.roas - a.roas);
    const bestAd  = ranked[0]  ? { name: ranked[0].ad_name,  roas: ranked[0].roas,  spend: ranked[0].spend }  : null;
    const worstAd = ranked.length > 1
      ? { name: ranked.at(-1).ad_name, roas: ranked.at(-1).roas, spend: ranked.at(-1).spend }
      : null;

    return res.status(200).json({
      sales: {
        today:     { revenue: salesToday.revenue, orders: salesToday.orders },
        yesterday: { revenue: salesYest.revenue,  orders: salesYest.orders  },
        week:      { revenue: sales7d.revenue,     orders: sales7d.orders    },
      },
      top_products_7d: products7d.slice(0, 3).map(p => ({ name: p.name, units: p.units, revenue: p.revenue })),
      ads: {
        today: { spend: sumToday.totalSpend, purchases: sumToday.totalPurchases, roas: sumToday.roas },
        week:  { spend: sum7d.totalSpend,    purchases: sum7d.totalPurchases,    roas: sum7d.roas    },
        best_ad:  bestAd,
        worst_ad: worstAd,
      },
    });
  } catch (err) {
    console.error('[cron/daily] agent-snapshot error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}

// ── Marketing team (Phase 1: research → create → propose → post) ─────────────

function originBase(req) {
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['host'];
  return `${proto}://${host}`;
}

async function kickSelf(req, action, extraQs = '') {
  // Fire-and-forget to self. We race the fetch against a tiny delay so the
  // TCP/TLS handshake to Vercel's edge has time to start before the parent
  // invocation returns (otherwise the runtime may terminate the socket mid
  // connect and the chained call never reaches the server).
  const passcode = process.env.OPERATOR_PASSCODE;
  const url = `${originBase(req)}/api/cron/daily?action=${action}&chain=1${extraQs ? '&' + extraQs : ''}`;
  await Promise.race([
    fetch(url, { headers: { Authorization: 'Bearer ' + passcode } })
      .catch(e => console.error(`[marketing] kick ${action} failed:`, e.message)),
    new Promise(r => setTimeout(r, 400)),
  ]);
}

// Research is chained because Hobby caps every function at 60s. We pick 4
// source buckets per day from a rotating catalogue and chain them:
//   research → topic[0] → topic[1] → topic[2] → topic[3] → synth → propose
async function handleMarketingResearch(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });
  try {
    const picks = await chooseTodaysTopics();
    kickSelf(req, 'marketing-research-topic', `topic=${picks[0]}`);
    return res.status(200).json({
      ok: true,
      chained: true,
      todays_topics: picks,
      chain: [...picks.map(t => `topic:${t}`), 'synth', 'propose-ideas'],
      message: 'research chain started; see marketing:report:YYYY-MM-DD in KV or /mission for results',
    });
  } catch (err) {
    console.error('[cron/daily] marketing-research error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}

async function handleMarketingResearchTopic(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });
  const topic = req.query.topic;
  const all = allTopicKeys();
  if (!all.includes(topic)) {
    return res.status(400).json({ error: `topic must be one of ${all.join(', ')}` });
  }
  try {
    const record = await runResearchTopic(topic);
    // Chain to next topic in today's picked list, or to synth if last.
    const todays = await getTopicsForToday();
    const idx = todays.indexOf(topic);
    const next = idx >= 0 ? todays[idx + 1] : null;
    if (req.query.chain === '1') {
      if (next) kickSelf(req, 'marketing-research-topic', `topic=${next}`);
      else kickSelf(req, 'marketing-research-synth');
    }
    return res.status(200).json({
      ok: true,
      topic,
      findings: record.findings.length,
      citations: record.citations_count,
      next: next ? `topic:${next}` : 'synth',
    });
  } catch (err) {
    console.error(`[cron/daily] research-topic ${req.query.topic} error:`, err.message);
    return res.status(500).json({ error: err.message });
  }
}

async function handleMarketingResearchSynth(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });
  try {
    const { brief, ideas } = await runResearchSynth();
    if (req.query.chain === '1') kickSelf(req, 'marketing-propose-ideas');
    return res.status(200).json({
      ok: true,
      brief: { picked_types: brief.picked_types, _citations_count: brief._citations_count },
      ideas: ideas.map(i => ({ id: i.id, content_type: i.content_type, product_name: i.product_name })),
    });
  } catch (err) {
    console.error('[cron/daily] research-synth error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}

async function handleMarketingProposeIdeas(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });
  try {
    const { kv } = await import('@vercel/kv');
    const brief = await kv.get(`marketing:brief:${new Date().toISOString().slice(0, 10)}`);
    if (!brief) return res.status(404).json({ error: 'no brief for today — run marketing-research first' });
    const ideas = [];
    for (const id of brief.idea_ids || []) {
      const idea = await getIdea(id);
      if (idea) ideas.push(idea);
    }
    const limitRaw = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined;
    const result = await sendIdeaCards(ideas, { limit });
    // Follow with the research report so every batch ends with "show your work".
    // Only send on a full-batch send (no limit), otherwise test cards would
    // repost the report.
    let reportResult = null;
    if (!limit) {
      reportResult = await sendResearchReportToTelegram().catch(err => {
        console.warn('[marketing] report send failed:', err.message);
        return { error: err.message };
      });
    }
    return res.status(200).json({ ok: true, ...result, report: reportResult });
  } catch (err) {
    console.error('[cron/daily] marketing-propose-ideas error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}

async function handleMarketingReport(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });
  try {
    const rec = await getTodaysReport();
    if (!rec) return res.status(404).json({ error: 'no report for today — run marketing-research first' });
    if (req.query.send === '1') {
      const out = await sendResearchReportToTelegram();
      return res.status(200).json({ ok: true, send: out, md: rec.md });
    }
    return res.status(200).json({ ok: true, md: rec.md, _ts: rec._ts });
  } catch (err) {
    console.error('[cron/daily] marketing-report error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}

async function handleMarketingStartShoot(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });
  const ideaId = req.query.idea_id;
  if (!ideaId) return res.status(400).json({ error: 'idea_id required' });
  try {
    const result = await startShootPath(ideaId);
    return res.status(200).json({ ok: true, ...result });
  } catch (err) { return res.status(500).json({ error: err.message }); }
}

async function handleMarketingStartJarvis(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });
  const ideaId = req.query.idea_id;
  if (!ideaId) return res.status(400).json({ error: 'idea_id required' });
  try {
    const overrideCap = req.query.override === '1';
    const result = await startJarvisPath(ideaId, { overrideCap });
    if (result.piece) await sendPreview(result.piece);
    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    console.error('[cron/daily] marketing-start-jarvis error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}

async function handleMarketingSkipIdea(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });
  const ideaId = req.query.idea_id;
  if (!ideaId) return res.status(400).json({ error: 'idea_id required' });
  try {
    const result = await skipIdea(ideaId);
    return res.status(200).json({ ok: true, ...result });
  } catch (err) { return res.status(500).json({ error: err.message }); }
}

async function handleMarketingPost(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });
  const pieceId = req.query.piece_id;
  if (!pieceId) return res.status(400).json({ error: 'piece_id required' });
  try {
    const result = await postApprovedPiece(pieceId);
    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    console.error('[cron/daily] marketing-post error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}

async function handleMetaScopesCheck(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });
  try {
    const result = await checkMetaScopes();
    return res.status(200).json(result);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

async function handleTelegramSetup(req, res) {
  if (!checkPasscode(req)) return res.status(401).json({ error: 'unauthorized' });
  try {
    const result = await telegramRegisterWebhook(originBase(req));
    // Don't echo the secret_token back, even though it's just the passcode.
    const info = { ...result.info };
    delete info.url;  // contains query params; webhook URL already returned separately
    return res.status(200).json({
      ok: true,
      webhook_url: result.webhookUrl,
      pending_update_count: info.pending_update_count,
      last_error_message: info.last_error_message || null,
      has_custom_certificate: info.has_custom_certificate || false,
    });
  } catch (err) {
    console.error('[cron/daily] telegram-setup error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}

// ── Giveaway picker ───────────────────────────────────────────────────────────

async function handleGiveawayPick(req, res) {
  const secret = process.env.JARVIS_TOOL_SECRET || '';
  const provided = req.headers['x-jarvis-secret'] || '';
  if (!secret || provided !== secret) return res.status(403).json({ error: 'forbidden' });

  const postUrl = req.query.post_url || null;
  const requireTag = req.query.require_tag === 'true';

  try {
    const result = await pickGiveawayWinner({ postUrl, requireTag });
    console.log(`[activity] giveaway_winner username=${result.winner} entries=${result.total_entries} post=${result.post_url}`);
    return res.status(200).json(result);
  } catch (err) {
    console.error('[giveaway] error:', err.message);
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
  if (action === 'hud-data') return handleHudData(req, res);
  if (action === 'voice-token') return handleVoiceToken(req, res);
  if (action === 'voice-diag') return handleVoiceDiag(req, res);
  if (action === 'agent-snapshot') return handleAgentSnapshot(req, res);
  if (action === 'register-webhook') return handleRegisterWebhook(req, res);
  if (action === 'giveaway-pick') return handleGiveawayPick(req, res);
  if (action === 'marketing-research') return handleMarketingResearch(req, res);
  if (action === 'marketing-research-topic') return handleMarketingResearchTopic(req, res);
  if (action === 'marketing-research-synth') return handleMarketingResearchSynth(req, res);
  if (action === 'marketing-propose-ideas') return handleMarketingProposeIdeas(req, res);
  if (action === 'marketing-report') return handleMarketingReport(req, res);
  if (action === 'marketing-start-shoot') return handleMarketingStartShoot(req, res);
  if (action === 'marketing-start-jarvis') return handleMarketingStartJarvis(req, res);
  if (action === 'marketing-skip-idea') return handleMarketingSkipIdea(req, res);
  if (action === 'marketing-post') return handleMarketingPost(req, res);
  if (action === 'meta-scopes-check') return handleMetaScopesCheck(req, res);
  if (action === 'telegram-setup') return handleTelegramSetup(req, res);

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
        await makeAlertCall(alertText);
        log.alert = 'call';
      }
    } else {
      log.alert = 'no-alert';
    }
  } catch (err) {
    console.error('[cron/daily] ad-check error:', err.message);
    log.errors.push(`ad-check: ${err.message}`);
  }

  // ── 3. Marketing team (fire-and-forget; each step chains to the next via self-fetch) ──
  try {
    kickSelf(req, 'marketing-research');
    log.marketing = 'kicked';
  } catch (err) {
    console.error('[cron/daily] marketing kickoff error:', err.message);
    log.errors.push(`marketing: ${err.message}`);
  }

  return res.status(200).json(log);
}
