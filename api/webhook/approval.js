export const config = { maxDuration: 30, api: { bodyParser: false } };

import {
  markApproved,
  markRejected,
  postApprovedPiece,
  sendForApproval,
  telegramSecretOk,
  twilioSigOk,
} from '../../lib/marketing.js';

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function buildUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['host'];
  const u = new URL(req.url, `${proto}://${host}`);
  u.searchParams.delete('source');
  return u.toString();
}

async function ackTelegramCallback(callbackQueryId, text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_query_id: callbackQueryId, text }),
  }).catch(() => {});
}

async function sendTelegramMessage(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text }),
  }).catch(() => {});
}

async function sendSms(text) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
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
  }).catch(() => {});
}

function twimlEmptyOk(res) {
  res.setHeader('Content-Type', 'text/xml; charset=utf-8');
  res.send('<?xml version="1.0" encoding="UTF-8"?><Response/>');
}

// ─── Telegram path ───────────────────────────────────────────────────────────
async function handleTelegram(req, res, raw) {
  if (!telegramSecretOk(req)) return res.status(403).json({ error: 'forbidden' });

  let update;
  try { update = JSON.parse(raw.toString('utf8')); }
  catch { return res.status(400).json({ error: 'bad json' }); }

  const cb = update.callback_query;
  if (!cb) return res.status(200).json({ ignored: true });

  // Only the bot owner's chat can approve.
  const ownerChat = String(process.env.TELEGRAM_CHAT_ID || '');
  const fromChat = String(cb.message?.chat?.id || '');
  if (!ownerChat || ownerChat !== fromChat) {
    await ackTelegramCallback(cb.id, 'Not authorized');
    return res.status(200).json({ ok: false, reason: 'owner mismatch' });
  }

  const [action, pieceId] = (cb.data || '').split(':');
  if (!action || !pieceId) {
    await ackTelegramCallback(cb.id, 'Bad payload');
    return res.status(200).json({ ok: false });
  }

  try {
    if (action === 'approve') {
      await markApproved(pieceId);
      await ackTelegramCallback(cb.id, 'Approved — publishing…');
      const { ig_post_id } = await postApprovedPiece(pieceId);
      await sendTelegramMessage(`✅ Published to Instagram\nPost id: ${ig_post_id}`);
    } else if (action === 'reject') {
      await markRejected(pieceId);
      await ackTelegramCallback(cb.id, 'Rejected');
      await sendTelegramMessage(`❌ Piece ${pieceId} rejected and archived.`);
    } else if (action === 'redo') {
      await markRejected(pieceId, 'redo');
      await ackTelegramCallback(cb.id, 'Regenerating…');
      // Kick off a new create via self-fetch so we don't block this webhook.
      const proto = req.headers['x-forwarded-proto'] || 'https';
      const host = req.headers['host'];
      const passcode = process.env.OPERATOR_PASSCODE;
      fetch(`${proto}://${host}/api/cron/daily?action=marketing-create&chain=1`, {
        headers: { Authorization: 'Bearer ' + passcode },
      }).catch(e => console.error('[approval] redo kickoff failed:', e.message));
    } else {
      await ackTelegramCallback(cb.id, 'Unknown action');
    }
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[approval/telegram] error:', err.message);
    await sendTelegramMessage(`⚠️ ${action} failed for ${pieceId}: ${err.message}`);
    return res.status(200).json({ ok: false, error: err.message });
  }
}

// ─── Twilio SMS path ─────────────────────────────────────────────────────────
async function handleTwilio(req, res, raw) {
  const authToken = process.env.TWILIO_AUTH_TOKEN || '';
  const signature = req.headers['x-twilio-signature'] || '';
  const params = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));

  const validationUrl = buildUrl(req);
  if (!twilioSigOk(authToken, validationUrl, params, signature)) {
    return res.status(403).json({ error: 'bad signature' });
  }

  if ((params.From || '') !== (process.env.MY_PHONE_NUMBER || '')) {
    return twimlEmptyOk(res);
  }

  const body = (params.Body || '').trim();
  const m = body.match(/^(yes|no|redo)\s+(p_[a-z0-9]+)(?:\s+(.*))?$/i);
  if (!m) {
    await sendSms('Reply with: YES <id>, NO <id>, or REDO <id> <notes>');
    return twimlEmptyOk(res);
  }
  const [, verb, pieceId, notes] = m;
  const v = verb.toLowerCase();

  try {
    if (v === 'yes') {
      await markApproved(pieceId);
      const { ig_post_id } = await postApprovedPiece(pieceId);
      await sendSms(`Published to IG. Post id ${ig_post_id}`);
    } else if (v === 'no') {
      await markRejected(pieceId);
      await sendSms(`Rejected ${pieceId}.`);
    } else if (v === 'redo') {
      await markRejected(pieceId, notes || 'redo');
      const proto = req.headers['x-forwarded-proto'] || 'https';
      const host = req.headers['host'];
      const passcode = process.env.OPERATOR_PASSCODE;
      fetch(`${proto}://${host}/api/cron/daily?action=marketing-create&chain=1`, {
        headers: { Authorization: 'Bearer ' + passcode },
      }).catch(e => console.error('[approval] redo kickoff failed:', e.message));
      await sendSms(`Regenerating ${pieceId}…`);
    }
    return twimlEmptyOk(res);
  } catch (err) {
    console.error('[approval/twilio] error:', err.message);
    await sendSms(`Error on ${verb} ${pieceId}: ${err.message}`);
    return twimlEmptyOk(res);
  }
}

// ─── Router ──────────────────────────────────────────────────────────────────
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  const raw = await readRawBody(req);

  const source = req.query.source
    || (req.headers['x-telegram-bot-api-secret-token'] ? 'telegram' : 'twilio');

  if (source === 'telegram') return handleTelegram(req, res, raw);
  return handleTwilio(req, res, raw);
}
