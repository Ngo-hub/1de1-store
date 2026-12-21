function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export default function handler(req, res) {
  const msg = req.query?.msg || '1DE1 alert. Check your ads.';

  res.setHeader('Content-Type', 'text/xml');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="man" language="en-US">${escapeXml(msg)}</Say>
  <Pause length="1"/>
  <Say voice="man" language="en-US">End of alert. Goodbye.</Say>
</Response>`);
}
