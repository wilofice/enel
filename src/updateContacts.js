const { pool } = require('./db');
const config = require('./config');
const { sanitizeContactName, SQL_NAME_PREFERENCE, SQL_NAME_PREFERENCE_SQLITE } = require('./contactName');

const REFRESH_KEY = 'contactsRefreshedAt';

async function getLastRefresh() {
  const { rows } = await pool.query(
    `SELECT value FROM AppMeta WHERE key=$1`,
    [REFRESH_KEY]
  );
  return rows[0] ? new Date(rows[0].value) : null;
}

async function updateLastRefresh() {
  await pool.query(
    `INSERT INTO AppMeta(key, value) VALUES($1, $2)
     ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`,
    [REFRESH_KEY, new Date().toISOString()]
  );
}

async function shouldRefresh() {
  const frequencyDays = config.contactRefreshDays || 7;
  const last = await getLastRefresh();
  if (!last) return true;
  const diffMs = Date.now() - last.getTime();
  return diffMs > frequencyDays * 24 * 60 * 60 * 1000;
}

function normalizeContactNumber(waId) {
  if (!waId) return null;
  const text = String(waId);
  const atIndex = text.indexOf('@');
  const base = atIndex === -1 ? text : text.slice(0, atIndex);
  const digits = base.replace(/\D/g, '');
  return digits.length >= 7 ? digits : null;
}

async function buildLastSentMap() {
  const map = new Map();
  try {
    const { rows } = await pool.query(
      `SELECT chatId, MAX(timestamp) AS last_sent
         FROM Messages
        WHERE fromMe = true
        GROUP BY chatId`
    );
    for (const row of rows) {
      map.set(row.chatid, Number(row.last_sent));
    }
  } catch (err) {
    console.error('Failed to build last-sent map', err.message);
  }
  return map;
}

async function buildLastMessageMap() {
  const map = new Map();
  try {
    const { rows } = await pool.query(
      `SELECT chatId, MAX(timestamp) AS last_msg
         FROM Messages
        GROUP BY chatId`
    );
    for (const row of rows) {
      map.set(row.chatid, Number(row.last_msg));
    }
  } catch (err) {
    console.error('Failed to build last-message map', err.message);
  }
  return map;
}

async function refreshContacts(client) {
  try {
    console.log('Refreshing contacts from WhatsApp...');
    const contacts = await client.getContacts();
    let count = 0;
    const lastSentMap = await buildLastSentMap();
     const lastMessageMap = await buildLastMessageMap();
    for (const c of contacts) {
      const waId = c.id?._serialized || c.id;
      if (!waId || waId.endsWith('@g.us') || waId.endsWith('@newsletter') || waId === 'status@broadcast') continue;
      const name = sanitizeContactName(c.pushname || c.name || null, waId);
      const numberFromContact = normalizeContactNumber(c.number || null);
      const numberFromId = waId.endsWith('@c.us') ? normalizeContactNumber(waId) : null;
      const contactNumber = numberFromContact || numberFromId;
      const lastSentAt = lastSentMap.get(waId) || null;
      const lastMessageAt = lastMessageMap.get(waId) || null;
      const namePreferenceSql = pool.driver === 'sqlite' ? SQL_NAME_PREFERENCE_SQLITE : SQL_NAME_PREFERENCE;
      await pool.query(
        `INSERT INTO Contacts(id, name, contactNumber, lastSentAt, lastMessageAt) VALUES($1, $2, $3, $4, $5)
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
        [waId, name, contactNumber, lastSentAt, lastMessageAt]
      );
      count++;
    }
    await updateLastRefresh();
    console.log(`Contacts refreshed: ${count} contacts upserted.`);
  } catch (err) {
    console.error('Failed to refresh contacts:', err.message);
  }
}

module.exports = { refreshContacts, shouldRefresh };
