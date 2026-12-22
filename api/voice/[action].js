export const config = { maxDuration: 30 };

import { createHmac } from 'crypto';
import { chat } from '../../lib/jarvis.js';

const ELEVENLABS_VOICE_ID = 'pNInz6obpgDQGcFmaJgB';
const ELEVENLABS_MODEL = 'eleven_monolingual_v1';

function elevenKey() {
  return process.env.ELEVENLABS_API_KEY || process.env.ELEVEN_API_KEY || '';
}

function verifyTwilioSig(authToken, reqUrl, params, signature) {
  const sorted = Object.keys(params).sort();
  const str = reqUrl + sorted.map(k => k + params[k]).join('');
  const expected = createHmac('sha1', authToken).update(str, 'utf8').digest('base64');
  return expected === signature;
}

function buildUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['host'];
  return `${proto}://${host}${req.url}`;
}

function twiml(xml) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${xml}</Response>`;
}

function xmlEsc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function encodeCtx(messages) {
  return Buffer.from(JSON.stringify(messages.slice(-8))).toString('base64url');
}

function decodeCtx(ctx) {
  if (!ctx) return [];
  try {
    return JSON.parse(Buffer.from(ctx, 'base64url').toString('utf8'));
  } catch {
    return [];
  }
}

async function probeElevenLabs(key) {
  if (!key) return false;
  try {
    const res = await fetch('https://api.elevenlabs.io/v1/user', {
      headers: { 'xi-api-key': key },
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// ── Incoming call ──────────────────────────────────────────────────────────────

async function handleIncoming(req, res) {
  const authToken = process.env.TWILIO_AUTH_TOKEN || '';
  const signature = req.headers['x-twilio-signature'] || '';
  const params = req.body || {};

  if (!verifyTwilioSig(authToken, buildUrl(req), params, signature)) {
    return res.status(403).end();
  }

  if ((params.From || '') !== (process.env.MY_PHONE_NUMBER || '')) {
    return res.type('text/xml').send(twiml('<Reject/>'));
  }

  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['host'];

  res.type('text/xml').send(twiml(
    `<Say voice="man">Hey. Jarvis here. What do you need?</Say>` +
    `<Gather input="speech" action="${proto}://${host}/api/voice/respond" method="POST" speechTimeout="auto" language="en-US">` +
    `</Gather>`
  ));
}

// ── Respond ────────────────────────────────────────────────────────────────────

async function handleRespond(req, res) {
  const authToken = process.env.TWILIO_AUTH_TOKEN || '';
  const signature = req.headers['x-twilio-signature'] || '';
  const params = req.body || {};

  if (!verifyTwilioSig(authToken, buildUrl(req), params, signature)) {
    return res.status(403).end();
  }

  const speech = (params.SpeechResult || '').trim();

  const byeWords = ['bye', 'goodbye', 'adios', 'adiós', 'hasta luego', 'that\'s all'];
  if (!speech || byeWords.some(w => speech.toLowerCase().includes(w))) {
    return res.type('text/xml').send(twiml(
      `<Say voice="man">Talk to you later.</Say><Hangup/>`
    ));
  }

  const messages = decodeCtx(req.query.ctx);

  let replyText;
  let newMessages;
  try {
    const result = await chat(messages, speech);
    replyText = result.text;
    newMessages = result.messages;
  } catch (err) {
    console.error('[voice/respond] Jarvis error:', err.message);
    replyText = "I'm having trouble right now. Try again later.";
    newMessages = messages;
  }

  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['host'];
  const nextAction = `${proto}://${host}/api/voice/respond?ctx=${encodeURIComponent(encodeCtx(newMessages))}`;

  const key = elevenKey();
  const elevenOk = await probeElevenLabs(key);

  let sayXml;
  if (elevenOk) {
    const ttsUrl = `${proto}://${host}/api/voice/tts?text=${encodeURIComponent(replyText)}`;
    sayXml = `<Play>${xmlEsc(ttsUrl)}</Play>`;
  } else {
    sayXml = `<Say voice="man">${xmlEsc(replyText)}</Say>`;
  }

  res.type('text/xml').send(twiml(
    `${sayXml}` +
    `<Gather input="speech" action="${nextAction}" method="POST" speechTimeout="auto" language="en-US">` +
    `</Gather>`
  ));
}

// ── TTS ────────────────────────────────────────────────────────────────────────

async function handleTts(req, res) {
  const text = (req.query.text || '').slice(0, 500);
  if (!text) return res.status(400).end();

  const key = elevenKey();
  if (!key) return res.status(503).end();

  const r = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE_ID}`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': key,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify({ text, model_id: ELEVENLABS_MODEL }),
    }
  );

  if (!r.ok) {
    console.error('[voice/tts] ElevenLabs error:', r.status);
    return res.status(502).end();
  }

  const buf = await r.arrayBuffer();
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-store');
  res.send(Buffer.from(buf));
}

// ── Router ─────────────────────────────────────────────────────────────────────

export default async function handler(req, res) {
  const { action } = req.query;

  if (action === 'incoming') {
    if (req.method !== 'POST') return res.status(405).end();
    return handleIncoming(req, res);
  }

  if (action === 'respond') {
    if (req.method !== 'POST') return res.status(405).end();
    return handleRespond(req, res);
  }

  if (action === 'tts') {
    if (req.method !== 'GET') return res.status(405).end();
    return handleTts(req, res);
  }

  return res.status(404).json({ error: 'unknown action' });
}
