export const config = { maxDuration: 30 };

import { createHmac } from 'crypto';
import { chat } from '../../lib/jarvis.js';

const BYE_RE = /\b(bye|goodbye|adios|adi[oó]s|chao|chau|ciao|that'?s all|that is all|hasta luego|nos vemos)\b/i;

function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function validateTwilioSig(req) {
  const authToken = process.env.TWILIO_AUTH_TOKEN || '';
  const sig = req.headers['x-twilio-signature'] || '';
  if (!sig) return false;

  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['host'];
  // Full URL including query string — Twilio signs the entire action URL
  const url = `${proto}://${host}${req.url}`;

  let str = url;
  if (req.body && typeof req.body === 'object') {
    Object.keys(req.body)
      .sort()
      .forEach(k => { str += k + req.body[k]; });
  }

  const expected = createHmac('sha1', authToken).update(str).digest('base64');
  return expected === sig;
}

function decodeCtx(ctxParam) {
  if (!ctxParam) return [];
  try {
    return JSON.parse(Buffer.from(ctxParam, 'base64url').toString('utf8'));
  } catch {
    return [];
  }
}

function encodeCtx(messages) {
  // Keep last 8 messages (4 exchanges) to avoid URL bloat
  const slim = messages.slice(-8);
  return Buffer.from(JSON.stringify(slim)).toString('base64url');
}

async function elevenLabsReachable() {
  const key = process.env.ELEVENLABS_API_KEY || process.env.ELEVEN_API_KEY;
  if (!key) return false;
  try {
    const r = await fetch('https://api.elevenlabs.io/v1/user', {
      headers: { 'xi-api-key': key },
      signal: AbortSignal.timeout(3000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  res.setHeader('Content-Type', 'text/xml');

  if (!validateTwilioSig(req)) {
    return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`);
  }

  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['host'];
  const baseUrl = `${proto}://${host}`;

  const speech = (req.body?.SpeechResult || '').trim();
  const ctxParam = req.query?.ctx || '';
  const history = decodeCtx(ctxParam);

  // No speech captured — re-gather with same context
  if (!speech) {
    const gatherAction = escapeXml(`${baseUrl}/api/voice/respond?ctx=${ctxParam}`);
    return res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="man" language="en-US">Didn't catch that. Go ahead.</Say>
  <Gather input="speech" action="${gatherAction}" method="POST" timeout="5" speechTimeout="auto">
  </Gather>
  <Hangup/>
</Response>`);
  }

  // Farewell — hang up gracefully
  if (BYE_RE.test(speech)) {
    return res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="man" language="en-US">Got it. Talk later.</Say>
  <Hangup/>
</Response>`);
  }

  // Send to Jarvis
  let jarvisText;
  let updatedHistory;
  try {
    const result = await chat(history, speech);
    jarvisText = result.text;
    updatedHistory = result.messages;
  } catch (err) {
    console.error('[voice/respond] Jarvis error:', err.message);
    jarvisText = "Having trouble right now. Try asking again.";
    updatedHistory = history;
  }

  const newCtx = encodeCtx(updatedHistory);
  const nextAction = escapeXml(`${baseUrl}/api/voice/respond?ctx=${newCtx}`);

  // Choose TTS or fallback Say
  const useTts = await elevenLabsReachable();
  let playOrSay;
  if (useTts) {
    const ttsUrl = escapeXml(`${baseUrl}/api/voice/tts?text=${encodeURIComponent(jarvisText)}`);
    playOrSay = `<Play>${ttsUrl}</Play>`;
  } else {
    playOrSay = `<Say voice="man" language="en-US">${escapeXml(jarvisText)}</Say>`;
  }

  return res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${playOrSay}
  <Gather input="speech" action="${nextAction}" method="POST" timeout="6" speechTimeout="auto">
  </Gather>
  <Say voice="man" language="en-US">Anything else?</Say>
  <Hangup/>
</Response>`);
}
