const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { pool } = require('./db');
const basicAuth = require('express-basic-auth');
const csurf = require('csurf');
const cookieParser = require('cookie-parser');
const config = require('./config');
const { createApi } = require('./api');
const connectionStatus = require('./connectionStatus');

function startDashboard(client) {
  const host = process.env.ENEL_BIND_HOST || '127.0.0.1';
  if (host !== '127.0.0.1' && host !== '::1' && !(config.dashboardUser && config.dashboardPass)) {
    throw new Error('Dashboard credentials required for non-local binding');
  }
  const app = express();
  const server = http.createServer(app);
  const io = new Server(server);
  if (config.dashboardUser && config.dashboardPass) {
    const users = {};
    users[config.dashboardUser] = config.dashboardPass;
    app.use(basicAuth({ users, challenge: true }));
  }
  app.use('/api/v1', createApi({ pool, connectionStatus,
    mediaRoot: path.resolve(__dirname, '..', config.baseFolder) }));
  app.use(cookieParser());
  app.use(express.json());
  if (config.collectionMode) {
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(403).json({ error: 'Collection mode is read only' });
      next();
    });
  }
  app.use(csurf({ cookie: true }));
  app.use((req, res, next) => {
    res.cookie('XSRF-TOKEN', req.csrfToken());
    next();
  });
  app.use(express.static(path.join(__dirname, '../public')));

  app.get('/drafts', async (req, res) => {
    const { rows } = await pool.query(
      `SELECT * FROM Outbox WHERE status='draft' ORDER BY createdAt ASC`
    );
    res.json(rows);
  });

  app.post('/send/:id', async (req, res) => {
    if (config.collectionMode) return res.status(403).json({ error: 'Collection mode is read only' });
    const { sendMessage } = require('./send');
    const { id } = req.params;
    const result = await pool.query('SELECT * FROM Outbox WHERE id=$1', [id]);
    if (result.rowCount === 0) return res.status(404).send('Not found');
    if (config.approvalRequired) {
      await pool.query('UPDATE Outbox SET status=$1 WHERE id=$2', ['queued', id]);
      io.emit('refresh');
      return res.json({ queued: true });
    }
    const draft = result.rows[0];
    const sent = await sendMessage(client, draft.chatid, draft.text, draft.sourcemessageid);
    await pool.query(
      'UPDATE Outbox SET status=$1, sentMessageId=$2 WHERE id=$3',
      ['sent', sent && (sent.id?._serialized || sent.id), id]
    );
    io.emit('refresh');
    res.json(sent ? { ok: true } : { ok: false });
  });

  app.post('/asr/start', (req, res) => {
    const audioJob = require('./audioJob');
    audioJob.startProcessing();
    res.json({ running: true });
  });

  app.post('/asr/pause', (req, res) => {
    const audioJob = require('./audioJob');
    audioJob.pauseProcessing();
    res.json({ running: false });
  });

  app.get('/asr/status', (req, res) => {
    if (config.collectionMode) return res.json({ running: false });
    const audioJob = require('./audioJob');
    res.json({ running: audioJob.isProcessing() });
  });

  app.get('/outbox', async (req, res) => {
    const { rows } = await pool.query(
      `SELECT * FROM Outbox WHERE status <> 'sent' ORDER BY priority DESC, id ASC`
    );
    res.json(rows);
  });

  app.post('/outbox/retry/:id', async (req, res) => {
    const { id } = req.params;
    await pool.query('UPDATE Outbox SET status=$1, attempts=0 WHERE id=$2', ['queued', id]);
    io.emit('refresh');
    res.json({ ok: true });
  });

  app.get('/jobs', async (req, res) => {
    const { rows } = await pool.query('SELECT * FROM JobStatus');
    res.json(rows);
  });

  app.get('/sent-today', async (req, res) => {
    const start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    const ts = Math.floor(start.getTime() / 1000);
    const { rows } = await pool.query(
      `SELECT m.chatId, m.timestamp, m.body, c.name
       FROM Messages m
       LEFT JOIN Contacts c ON m.chatId = c.id
       WHERE m.fromMe = true AND m.timestamp >= $1
       ORDER BY m.timestamp DESC`,
      [ts]
    );
    res.json(rows);
  });

  app.get('/followups', async (req, res) => {
    const { rows } = await pool.query(
      `SELECT f.id, f.reason, f.messageId, f.createdAt, c.name, f.contactId
         FROM FollowUps f
         LEFT JOIN Contacts c ON f.contactId = c.id
        WHERE f.resolved = false
        ORDER BY f.createdAt DESC`
    );
    res.json(rows);
  });

  app.get('/contacts', async (req, res) => {
    const contactsQuery = pool.driver === 'sqlite'
      ? `
      WITH normalized_contacts AS (
        SELECT
          c.seq,
          c.id,
          c.name,
          c.profile,
          c.lastMessageAt,
          COALESCE(
            digits_only(c.contactNumber),
            CASE WHEN c.id LIKE '%@c.us' THEN substr(c.id, 1, instr(c.id, '@') - 1) ELSE NULL END
          ) AS contactNumber
        FROM Contacts c
      )
      SELECT
        c.seq,
        c.id,
        c.name,
        c.profile,
        c.contactNumber,
        c.lastMessageAt,
        COALESCE(c.lastMessageAt, MAX(m.timestamp)) AS last_sent
      FROM normalized_contacts c
      LEFT JOIN Messages m ON c.id = m.chatId
      WHERE is_valid_phone_digits(c.contactNumber) = 1
      GROUP BY c.id, c.seq, c.name, c.profile, c.contactNumber, c.lastMessageAt
      ORDER BY c.seq
    `
      : `
      WITH normalized_contacts AS (
        SELECT
          c.seq,
          c.id,
          c.name,
          c.profile,
          c.lastMessageAt,
          COALESCE(
            NULLIF(REGEXP_REPLACE(c.contactNumber, '[^0-9]', '', 'g'), ''),
            CASE WHEN c.id LIKE '%@c.us' THEN SPLIT_PART(c.id, '@', 1) ELSE NULL END
          ) AS contactNumber
        FROM Contacts c
      )
      SELECT
        c.seq,
        c.id,
        c.name,
        c.profile,
        c.contactNumber,
        c.lastMessageAt,
        COALESCE(c.lastMessageAt, MAX(m.timestamp)) as last_sent
      FROM normalized_contacts c
      LEFT JOIN Messages m ON c.id = m.chatId
      WHERE c.contactNumber ~ '^[0-9]{7,}$'
      GROUP BY c.id, c.seq, c.name, c.profile, c.contactNumber, c.lastMessageAt
      ORDER BY c.seq
    `;
    const { rows } = await pool.query(contactsQuery);
    res.json(rows);
  });

  app.get('/contacts/:id', async (req, res) => {
    const { id } = req.params;
    const { rows } = await pool.query('SELECT id, name, profile, contactNumber FROM Contacts WHERE id=$1', [id]);
    if (!rows.length) return res.status(404).send('Not found');
    res.json(rows[0]);
  });

  app.post('/contacts/:id/profile', async (req, res) => {
    const { id } = req.params;
    const { profile } = req.body || {};
    await pool.query('UPDATE Contacts SET profile=$2 WHERE id=$1', [id, profile]);
    res.json({ ok: true });
  });

  const port = config.dashboardPort || 3000;
  server.on('error', () => {
    console.error('Dashboard listener failed');
    process.exit(1);
  });
  server.listen(port, host, () => console.log(`Dashboard running on http://${host}:${port}`));
  return server;
}

if (require.main === module) {
  startDashboard(null);
}

module.exports = startDashboard;
