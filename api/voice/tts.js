export const config = { maxDuration: 15 };

// ElevenLabs Adam voice — change VOICE_ID to swap voices
const VOICE_ID = 'pNInz6obpgDQGcFmaJgB';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).end();

  const text = req.query?.text;
  if (!text) return res.status(400).json({ error: 'Missing text' });

  const key = process.env.ELEVENLABS_API_KEY || process.env.ELEVEN_API_KEY;
  if (!key) return res.status(500).json({ error: 'ElevenLabs key not configured' });

  const ttsRes = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID}`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': key,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify({
        text,
        model_id: 'eleven_monolingual_v1',
        voice_settings: { stability: 0.5, similarity_boost: 0.75 },
      }),
    }
  );

  if (!ttsRes.ok) {
    return res.status(502).json({ error: 'ElevenLabs error', status: ttsRes.status });
  }

  const buffer = Buffer.from(await ttsRes.arrayBuffer());
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Content-Length', buffer.length);
  res.setHeader('Cache-Control', 'no-cache');
  return res.send(buffer);
}
