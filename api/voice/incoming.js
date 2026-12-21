import { createHmac } from 'crypto';

function validateTwilioSig(req) {
  const authToken = process.env.TWILIO_AUTH_TOKEN || '';
  const sig = req.headers['x-twilio-signature'] || '';
  if (!sig) return false;

  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['host'];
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

export default function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  res.setHeader('Content-Type', 'text/xml');

  if (!validateTwilioSig(req)) {
    return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`);
  }

  const caller = (req.body?.From || '').trim();
  const myNumber = (process.env.MY_PHONE_NUMBER || '').trim();

  if (!myNumber || caller !== myNumber) {
    return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`);
  }

  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['host'];
  const baseUrl = `${proto}://${host}`;

  return res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="man" language="en-US">Jarvis. Go ahead.</Say>
  <Gather input="speech" action="${baseUrl}/api/voice/respond" method="POST" timeout="5" speechTimeout="auto" language="en-US">
  </Gather>
  <Say voice="man" language="en-US">I didn't catch that. Call back when you're ready.</Say>
  <Hangup/>
</Response>`);
}
