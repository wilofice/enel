const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mime = require('mime');
const { pool } = require('./db');
const config = require('./config');
const { sanitizeContactName, SQL_NAME_PREFERENCE, SQL_NAME_PREFERENCE_SQLITE } = require('./contactName');
const { resolveCanonicalContactId, linkIncomingReplyToCampaign } = require('./campaignStore');

function normalizeContactNumber(chatId) {
  if (!chatId) return null;
  const value = String(chatId);
  if (value.includes('@') && !value.endsWith('@c.us')) return null;
  const atIndex = value.indexOf('@');
  const base = atIndex === -1 ? value : value.slice(0, atIndex);
  const digits = base.replace(/\D/g, '');
  return digits.length >= 7 ? digits : null;
}

async function storeMessage(msg) {
  if (!msg || !msg.id) return;
  const id = msg.id._serialized || msg.id;
  const rawChatId = msg.fromMe ? msg.to : msg.from;
  const timestamp = msg.timestamp;
  const body = msg.body;
  const isLiveSqlite = pool.driver === 'sqlite' && typeof pool.querySync === 'function' && pool.query === pool._nativeQuery;

  let chatId = rawChatId;
  if (isLiveSqlite && rawChatId) {
    try {
      const resolved = resolveCanonicalContactId(pool, {
        chatId: rawChatId,
        phoneE164: rawChatId.endsWith('@c.us') ? `+${rawChatId.split('@')[0]}` : null
      });
      if (resolved) chatId = resolved;
    } catch (_) {
      // Keep rawChatId if alias table unavailable
    }
  }

  const contactNumber = normalizeContactNumber(chatId);
  const lastSentAt = msg.fromMe ? timestamp : null;
  const senderId = msg.fromMe ? msg.from : (msg.author || msg.from);
  const messageType = msg.type || (msg.hasMedia ? 'media' : 'chat');
  const quotedMessageId = msg.quotedMsgId || (msg._data ? msg._data.quotedStanzaID || null : null);
  const namePreferenceSql = pool.driver === 'sqlite' ? SQL_NAME_PREFERENCE_SQLITE : SQL_NAME_PREFERENCE;

  try {
    const rawName =
      msg.notifyName ||
      msg.pushName ||
      (msg._data ? msg._data.notifyName || msg._data.pushName : null);
    const name = sanitizeContactName(rawName, chatId);
    await pool.query(
      `INSERT INTO Contacts(id, name, contactNumber, lastSentAt, lastMessageAt)
       VALUES($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         name = ${namePreferenceSql},
         contactNumber = COALESCE(EXCLUDED.contactNumber, Contacts.contactNumber),
         lastSentAt = CASE
           WHEN EXCLUDED.lastSentAt IS NOT NULL AND (Contacts.lastSentAt IS NULL OR EXCLUDED.lastSentAt > Contacts.lastSentAt)
             THEN EXCLUDED.lastSentAt
           ELSE Contacts.lastSentAt
         END,
         lastMessageAt = CASE
           WHEN EXCLUDED.lastMessageAt IS NOT NULL AND (Contacts.lastMessageAt IS NULL OR EXCLUDED.lastMessageAt > Contacts.lastMessageAt)
             THEN EXCLUDED.lastMessageAt
           ELSE Contacts.lastMessageAt
         END`,
      [chatId, name, contactNumber, lastSentAt, timestamp]
    );
    await pool.query(
      `INSERT INTO Messages(id, chatId, fromMe, timestamp, body, senderId, messageType, quotedMessageId)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      [id, chatId, msg.fromMe, timestamp, body, senderId, messageType, quotedMessageId]
    );
    if (isLiveSqlite && !msg.fromMe) {
      try {
        linkIncomingReplyToCampaign(pool, {
          incomingMessageId: id,
          chatId,
          quotedMessageId,
          timestamp
        });
      } catch (_) {
        // Non-fatal: message is already safely persisted in Messages
      }
    }
  } catch (err) {
    console.error('Failed to store message');
    throw err;
  }
}

function mediaPath(root, chatId, messageId, timestamp, mimeType) {
  const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
  const safeTime = Number.isFinite(Number(timestamp)) ? Number(timestamp) : 0;
  const date = new Date(safeTime * 1000).toISOString().slice(0, 10);
  const ext = mimeType === 'audio/ogg' ? 'ogg' : (mime.getExtension(mimeType || '') || 'bin');
  return path.join(path.resolve(root), hash(chatId), date, `${hash(messageId)}.${ext}`);
}

async function storeMedia(msg) {
  if (!msg.hasMedia) return null;
  const id = msg.id._serialized || msg.id;

  try {
    const existing = await pool.query('SELECT status, filePath FROM Attachments WHERE messageId=$1', [id]);
    if (existing.rows[0]?.status === 'saved' && existing.rows[0]?.filepath && fs.existsSync(existing.rows[0].filepath)) {
      return existing.rows[0].filepath;
    }
    if (existing.rowCount) {
      await pool.query("UPDATE Attachments SET status='pending' WHERE messageId=$1", [id]);
    } else {
      await pool.query("INSERT INTO Attachments(messageId, status) VALUES ($1, 'pending')", [id]);
    }
    const media = await msg.downloadMedia();
    if (!media || !media.data) throw new Error('Empty media download');

    const contact = msg.fromMe ? msg.to : msg.from;
    const mimeType = media.mimetype || '';
    const root = path.resolve(__dirname, '..', config.baseFolder);
    const filePath = mediaPath(root, contact, id, msg.timestamp, mimeType);
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    const bytes = Buffer.from(media.data, 'base64');
    await fs.promises.writeFile(filePath, bytes, { flag: 'w' });

    await pool.query(
      "UPDATE Attachments SET filePath=$2, mimeType=$3, byteSize=$4, status='saved' WHERE messageId=$1",
      [id, filePath, mimeType, bytes.length]
    );
    console.log('Saved media');
    return filePath;
  } catch (err) {
    await pool.query("UPDATE Attachments SET status='failed' WHERE messageId=$1", [id]).catch(() => {});
    console.error('Failed to store media');
    return null;
  }
}

async function transcribeAndStore(msg, filePath) {
  if (config.collectionMode || !config.transcribeAudio) return;
  const asr = require('./asr');
  if (!filePath) return;
  const id = msg.id._serialized || msg.id;
  const result = await asr.transcribe(filePath, config.asrLanguage);
  if (!result || !result.text) return;
  const conf = result.confidence ?? 1;
  if (conf < config.transcriptThreshold) return;
  try {
    await pool.query(
      'INSERT INTO Transcripts(messageId, transcriptText, asrEngine, language, languageConfidence) VALUES ($1, $2, $3, $4, $5)',
      [id, result.text, config.asrEngine, result.language, result.languageConfidence]
    );
    console.log('Stored transcript for', id);
  } catch (err) {
    console.error('Failed to store transcript', err.message);
  }
}

async function saveMediaWithRetry(msg, attempt = 0) {
  const saved = await storeMedia(msg);
  if (!saved && attempt < 2) {
    setTimeout(() => { saveMediaWithRetry(msg, attempt + 1).catch(() => {}); }, 5000 * (attempt + 1));
  }
  return saved;
}

async function logMessageDetails(msg, opts = {}) {
  const {
    transcribe = config.transcribeAudio === true && !config.collectionMode,
    storeMessage: shouldStoreMessage = true,
    storeMedia: shouldStoreMedia = true
  } = opts;

  let filePath = null;
  if (shouldStoreMessage) {
    await storeMessage(msg);
  }
  if (shouldStoreMedia && shouldStoreMessage) {
    if (config.collectionMode) {
      if (msg.hasMedia) saveMediaWithRetry(msg).catch(() => {});
    } else {
      filePath = await storeMedia(msg);
    }
  } else if (shouldStoreMedia && !shouldStoreMessage) {
    console.warn('Cannot store media when storeMessage=false; skipping media download');
  }
  if (transcribe && filePath) {
    await transcribeAndStore(msg, filePath);
  }
}

module.exports = { logMessageDetails, storeMessage, storeMedia, transcribeAndStore, mediaPath };
