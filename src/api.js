const express = require('express');
const path = require('path');
const fs = require('fs');

function parisDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now);
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function parisOffset(ms) {
  const name = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Paris', timeZoneName: 'shortOffset'
  }).formatToParts(new Date(ms)).find(part => part.type === 'timeZoneName').value;
  const match = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(name);
  if (!match) throw new Error('Invalid Paris timezone offset');
  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3] || 0));
}

function localMidnight(date) {
  const [year, month, day] = date.split('-').map(Number);
  const utc = Date.UTC(year, month - 1, day);
  let value = utc - parisOffset(utc) * 60000;
  value = utc - parisOffset(value) * 60000;
  return Math.floor(value / 1000);
}

function parisDayBounds(input) {
  const date = input === 'today' ? parisDate() : input;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid date');
  const [year, month, day] = date.split('-').map(Number);
  const normalized = new Date(Date.UTC(year, month - 1, day));
  if (normalized.toISOString().slice(0, 10) !== date) throw new Error('Invalid date');
  const next = new Date(normalized.getTime() + 86400000).toISOString().slice(0, 10);
  return { from: localMidnight(date), to: localMidnight(next) };
}

function paging(query) {
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  const offset = query.offset === undefined ? 0 : Number(query.offset);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 ||
      !Number.isInteger(offset) || offset < 0 || offset > 1000000) throw new Error('Invalid pagination');
  return { limit, offset };
}

function filters(query, fixedChatId) {
  const terms = [];
  const values = [];
  const add = (sql, value) => { values.push(value); terms.push(sql.replace('?', `$${values.length}`)); };
  const chatId = fixedChatId || query.contact;
  if (chatId) add('m.chatId=?', String(chatId));
  if (query.direction) {
    if (!['incoming', 'outgoing'].includes(query.direction)) throw new Error('Invalid direction');
    add('m.fromMe=?', query.direction === 'outgoing');
  }
  if (query.type) add('m.messageType=?', String(query.type));
  if (query.q) add('LOWER(m.body) LIKE LOWER(?)', `%${String(query.q).slice(0, 200)}%`);
  if (query.date) {
    const bounds = parisDayBounds(query.date);
    add('m.timestamp>=?', bounds.from);
    add('m.timestamp<?', bounds.to);
  }
  for (const key of ['from', 'to']) {
    if (!query[key]) continue;
    const ms = Date.parse(query[key]);
    if (!Number.isFinite(ms) || !/^\d{4}-\d{2}-\d{2}T/.test(query[key])) throw new Error(`Invalid ${key}`);
    add(key === 'from' ? 'm.timestamp>=?' : 'm.timestamp<?', Math.floor(ms / 1000));
  }
  return { where: terms.length ? `WHERE ${terms.join(' AND ')}` : '', values };
}

function createApi({ pool, connectionStatus, mediaRoot }) {
  const router = express.Router();
  const root = path.resolve(mediaRoot || path.join(__dirname, '..', 'data'));
  router.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).json({ error: 'Read only' });
    next();
  });
  const run = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (err) {
      if (err.message.startsWith('Invalid ')) return res.status(400).json({ error: err.message });
      console.error('API query failed');
      res.status(500).json({ error: 'Internal error' });
    }
  };

  router.get('/status', run(async (req, res) => {
    let database = 'READY';
    let lastMessageAt = null;
    try {
      const result = await pool.query('SELECT MAX(timestamp) AS last_message FROM Messages');
      const value = result.rows[0]?.last_message;
      if (value) lastMessageAt = new Date(Number(value) * 1000).toISOString();
    } catch (_) { database = 'ERROR'; }
    res.json({ connection: connectionStatus.get(), database, lastMessageAt });
  }));

  router.get('/contacts', run(async (req, res) => {
    const { limit, offset } = paging(req.query);
    const values = [];
    let where = '';
    if (req.query.q) {
      values.push(`%${String(req.query.q).slice(0, 200)}%`);
      where = "WHERE LOWER(COALESCE(c.name, '')) LIKE LOWER($1) OR LOWER(COALESCE(c.contactNumber, '')) LIKE LOWER($1)";
    }
    values.push(limit, offset);
    const result = await pool.query(
      `SELECT c.id, c.name, c.contactNumber, c.lastMessageAt
       FROM Contacts c ${where} ORDER BY c.lastMessageAt DESC NULLS LAST, c.id
       LIMIT $${values.length - 1} OFFSET $${values.length}`, values);
    res.json({ items: result.rows, limit, offset });
  }));

  const listMessages = fixed => run(async (req, res) => {
    const { limit, offset } = paging(req.query);
    const { where, values } = filters(req.query, fixed ? req.params.id : null);
    values.push(limit, offset);
    const result = await pool.query(
      `SELECT m.id, m.chatId, m.senderId, m.fromMe, m.timestamp, m.body, m.messageType,
              c.name AS contactName, sc.name AS senderName,
              a.mimeType, a.byteSize, a.status AS mediaStatus
       FROM Messages m LEFT JOIN Contacts c ON c.id=m.chatId
       LEFT JOIN Contacts sc ON sc.id=m.senderId
       LEFT JOIN Attachments a ON a.id = (
         SELECT MAX(a2.id) FROM Attachments a2 WHERE a2.messageId = m.id
       )
       ${where} ORDER BY m.timestamp DESC, m.id DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`, values);
    res.json({ items: result.rows, limit, offset });
  });
  router.get('/messages', listMessages(false));
  router.get('/conversations/:id/messages', listMessages(true));

  router.get('/audio', run(async (req, res) => {
    const { limit, offset } = paging(req.query);
    const { where, values } = filters(req.query, null);
    const audio = "(m.messageType IN ('ptt','audio') OR a.mimeType LIKE 'audio/%')";
    values.push(limit, offset);
    const result = await pool.query(
      `SELECT m.id, m.chatId, m.senderId, m.fromMe, m.timestamp, m.body,
              a.mimeType, a.byteSize, a.status AS mediaStatus
       FROM Messages m JOIN Attachments a ON a.id = (
         SELECT MAX(a2.id) FROM Attachments a2 WHERE a2.messageId = m.id
       )
       ${where} ${where ? 'AND' : 'WHERE'} ${audio}
       ORDER BY m.timestamp DESC, m.id DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`, values);
    res.json({ items: result.rows, limit, offset });
  }));

  router.get('/audio/:id/file', run(async (req, res) => {
    const result = await pool.query(
      `SELECT a.filePath, a.mimeType FROM Attachments a JOIN Messages m ON m.id=a.messageId
       WHERE m.id=$1 AND a.status='saved' AND a.mimeType LIKE 'audio/%'
       ORDER BY a.id DESC LIMIT 1`, [req.params.id]);
    if (!result.rows.length) return res.status(404).json({ error: 'Audio not found' });
    if (!result.rows[0].filepath) return res.status(404).json({ error: 'Audio not found' });
    const file = path.resolve(result.rows[0].filepath);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return res.status(404).json({ error: 'Audio not found' });
    res.type(result.rows[0].mimetype || 'application/octet-stream');
    res.sendFile(file);
  }));

  router.get('/statistics', run(async (req, res) => {
    const { where, values } = filters(req.query, null);
    const result = await pool.query(
      `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE m.fromMe) AS outgoing,
              COUNT(*) FILTER (WHERE NOT m.fromMe) AS incoming,
              COUNT(DISTINCT m.chatId) AS conversations
       FROM Messages m ${where}`, values);
    res.json(result.rows[0]);
  }));
  return router;
}

module.exports = { createApi, parisDayBounds };
