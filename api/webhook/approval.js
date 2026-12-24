export const config = { maxDuration: 60, api: { bodyParser: false } };

import {
  // idea / piece lifecycle
  getIdea,
  startShootPath,
  startJarvisPath,
  skipIdea,
  handleOperatorUpload,
  sendPreview,
  finalizeCapOverride,
  // final publish
  markApproved,
  markRejected,
  postApprovedPiece,
  // auth
  telegramSecretOk,
} from '../../lib/marketing.js';

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function tgAckCallback(cbId, text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_query_id: cbId, text }),
  }).catch(() => {});
}

async function tgSend(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text }),
  }).catch(() => {});
}

// ── Callback: idea / piece / cap buttons ────────────────────────────────────
async function handleCallback(cb) {
  const parts = (cb.data || '').split(':');
  const [kind, id, action] = parts;

  // Owner check — only the configured chat can act.
  const ownerChat = String(process.env.TELEGRAM_CHAT_ID || '');
  const fromChat = String(cb.message?.chat?.id || '');
  if (!ownerChat || ownerChat !== fromChat) {
    await tgAckCallback(cb.id, 'Not authorized');
    return;
  }

  try {
    if (kind === 'idea') {
      if (action === 'shoot') {
        await tgAckCallback(cb.id, 'Opening shot list…');
        await startShootPath(id);
      } else if (action === 'jarvis') {
        await tgAckCallback(cb.id, 'Firing up Jarvis…');
        const result = await startJarvisPath(id);
        if (result.awaitingCapOverride) {
          // The cap-override message was already sent inside requestCapOverride.
          return;
        }
        await sendPreview(result.piece);
      } else if (action === 'skip') {
        await tgAckCallback(cb.id, 'Skipped');
        await skipIdea(id);
        await tgSend(`⏭ Skipped idea ${id}.`);
      } else {
        await tgAckCallback(cb.id, 'Unknown idea action');
      }
      return;
    }

    if (kind === 'piece') {
      if (action === 'approve') {
        await tgAckCallback(cb.id, 'Approving — publishing…');
        await markApproved(id);
        const { ig_post_id, piece } = await postApprovedPiece(id);
        await tgSend(`✅ Published to Instagram\nPost id: ${ig_post_id}\nPath: ${piece?.path || '—'}`);
      } else if (action === 'reject') {
        await tgAckCallback(cb.id, 'Rejected');
        await markRejected(id);
        await tgSend(`❌ Piece ${id} rejected and archived.`);
      } else if (action === 'redo') {
        await tgAckCallback(cb.id, 'Regenerating…');
        await markRejected(id, 'redo');
        // Look up the idea and re-run the same path.
        const { kv } = await import('@vercel/kv');
        const piece = await kv.get(`marketing:piece:${id}`);
        if (piece?.idea_id) {
          if (piece.path === 'jarvis') {
            const result = await startJarvisPath(piece.idea_id);
            if (!result.awaitingCapOverride) await sendPreview(result.piece);
          } else if (piece.path === 'shoot') {
            await startShootPath(piece.idea_id);
          }
        }
      } else {
        await tgAckCallback(cb.id, 'Unknown piece action');
      }
      return;
    }

    if (kind === 'cap') {
      const allow = action === 'yes';
      const result = await finalizeCapOverride(id, allow);
      if (!result) {
        await tgAckCallback(cb.id, 'That override has expired');
        return;
      }
      if (!allow) {
        await tgAckCallback(cb.id, 'Skipped');
        await skipIdea(result.idea_id);
        await tgSend(`⛔ Skipped idea ${result.idea_id} (over cap).`);
        return;
      }
      await tgAckCallback(cb.id, 'Approved — generating…');
      const r = await startJarvisPath(result.idea_id, { overrideCap: true });
      if (r.piece) await sendPreview(r.piece);
      return;
    }

    await tgAckCallback(cb.id, 'Unknown action');
  } catch (err) {
    console.error('[approval/callback] error:', err.message);
    await tgAckCallback(cb.id, 'Error — see chat');
    await tgSend(`⚠️ ${kind}:${action} failed: ${err.message.slice(0, 220)}`);
  }
}

// ── Incoming operator upload (file or Drive link) ───────────────────────────
async function handleMessage(msg) {
  // Owner check.
  const ownerChat = String(process.env.TELEGRAM_CHAT_ID || '');
  const fromChat = String(msg.chat?.id || '');
  if (!ownerChat || ownerChat !== fromChat) return;

  const text = (msg.text || msg.caption || '').trim();
  const isDriveLink = /https?:\/\/(?:drive\.google\.com|dropbox\.com|wetransfer\.com)\/[^\s]+/i.test(text);

  let fileSpec = null;
  if (msg.video) {
    fileSpec = { file_id: msg.video.file_id, mime_type: msg.video.mime_type, size: msg.video.file_size };
  } else if (msg.document && /^(video|image)\//.test(msg.document.mime_type || '')) {
    fileSpec = { file_id: msg.document.file_id, mime_type: msg.document.mime_type, size: msg.document.file_size };
  } else if (msg.photo && Array.isArray(msg.photo) && msg.photo.length) {
    const biggest = msg.photo[msg.photo.length - 1];
    fileSpec = { file_id: biggest.file_id, mime_type: 'image/jpeg', size: biggest.file_size };
  } else if (isDriveLink) {
    fileSpec = { url: text.match(/https?:\/\/\S+/)[0] };
  }

  if (!fileSpec) return;  // ignore unrelated chat

  try {
    const result = await handleOperatorUpload(fileSpec);
    if (result.ignored) {
      await tgSend(`ℹ️ ${result.reason || 'nothing was awaiting an upload'}.`);
      return;
    }
    if (result.tooLarge) {
      await tgSend(`📦 ${result.message}`);
      return;
    }
    if (result.piece) {
      await tgSend(`📥 Received ${result.note}. Preparing preview…`);
      await sendPreview(result.piece);
    }
  } catch (err) {
    console.error('[approval/upload] error:', err.message);
    await tgSend(`⚠️ Upload failed: ${err.message.slice(0, 220)}`);
  }
}

// ── Router ───────────────────────────────────────────────────────────────────
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const raw = await readRawBody(req);
  const source = req.query.source || 'telegram';

  if (source !== 'telegram') {
    // Legacy Twilio path removed — the new flow is Telegram-only (richer UI +
    // reliable file upload). SMS fallback can be re-added later.
    return res.status(410).json({ error: 'Twilio approval path removed. Use Telegram.' });
  }

  if (!telegramSecretOk(req)) return res.status(403).json({ error: 'forbidden' });

  let update;
  try { update = JSON.parse(raw.toString('utf8')); }
  catch { return res.status(400).json({ error: 'bad json' }); }

  // Always 200 quickly so Telegram doesn't retry.
  res.status(200).json({ ok: true });

  if (update.callback_query) {
    handleCallback(update.callback_query).catch(e => console.error('[approval] cb err', e.message));
  } else if (update.message) {
    handleMessage(update.message).catch(e => console.error('[approval] msg err', e.message));
  }
}
