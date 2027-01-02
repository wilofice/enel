const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { pool } = require('./db');
const setupDb = require('./setupDb');
const {
  getCampaignSummary,
  listBatchRecipients,
  searchCampaignRecipients,
  getCampaignDefaultMessage,
  updateCampaignDefaultMessage,
  updateRecipientCustomMessage,
  listApprovedForPersonalization,
  saveRecipientBrief,
  saveRecipientDraft,
  decideRecipientMessage,
  getCampaignMediaConfig,
  setCampaignDefaultMedia,
  setRecipientAttachMedia,
  bulkApproveDraftedMessages,
  recordRecipientDecision,
  getResumeCursor
} = require('./campaignStore');
const { backupDatabase } = require('./storageBackup');
const { transcribeMessageById } = require('./audioJob');
const { hasWhisper } = require('./asr');

const DEFAULT_CAMPAIGN_ID = 'new-year-2027';
const ALLOWED_COHORTS = new Set(['named_first', 'unnamed_deferred']);
const SESSION_COOKIE = 'enel_review_session';

function normalizeIp(rawIp) {
  if (!rawIp) return '';
  const ip = String(rawIp).trim();
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

function isLoopbackIp(rawIp) {
  const ip = normalizeIp(rawIp);
  return ip === '127.0.0.1' || ip === '::1';
}

function isPrivateIpv4(ip) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some(n => n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  // Carrier-grade NAT / Tailscale (100.64.0.0/10)
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isAllowedClientIp(rawIp) {
  const ip = normalizeIp(rawIp);
  return isLoopbackIp(ip) || isPrivateIpv4(ip);
}

function isAllowedHostHeader(hostHeader, allowLan) {
  const host = String(hostHeader || '').split(':')[0].toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost') return true;
  if (allowLan && isPrivateIpv4(host)) return true;
  return false;
}

function isSameHostOrigin(originHeader, hostHeader, allowLan) {
  if (!originHeader) return true;
  try {
    const parsed = new URL(originHeader);
    const reqHost = String(hostHeader || '').split(':')[0].toLowerCase();
    const originHost = parsed.hostname.toLowerCase();
    if (originHost === reqHost) return true;
    if (['127.0.0.1', 'localhost'].includes(originHost) && ['127.0.0.1', 'localhost'].includes(reqHost)) {
      return true;
    }
    return allowLan && isPrivateIpv4(originHost) && originHost === reqHost;
  } catch (_) {
    return false;
  }
}

function detectLanIpv4() {
  const interfaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (!isPrivateIpv4(entry.address)) continue;
      const priority = /wi-?fi|wlan|ethernet/i.test(name) ? 1 : 2;
      candidates.push({ address: entry.address, name, priority });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority || a.address.localeCompare(b.address));
  return candidates[0] ? candidates[0].address : null;
}

function loadOrCreateAccessCredentials(credPath) {
  const absPath = path.resolve(credPath);
  try {
    if (fs.existsSync(absPath)) {
      const parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
      if (typeof parsed.accessCode === 'string' && parsed.accessCode.length >= 6 &&
          typeof parsed.sessionSecret === 'string' && parsed.sessionSecret.length >= 32) {
        return parsed;
      }
    }
  } catch (_) {
    // regenerate if unreadable
  }
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let code = '';
  for (let i = 0; i < 8; i++) {
    code += alphabet[bytes[i] % alphabet.length];
    if (i === 3) code += '-';
  }
  const creds = {
    createdAt: new Date().toISOString(),
    accessCode: code,
    sessionSecret: crypto.randomBytes(32).toString('hex')
  };
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, JSON.stringify(creds, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  return creds;
}

function parseCookies(cookieHeader) {
  const map = {};
  if (!cookieHeader) return map;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    map[key] = decodeURIComponent(val);
  }
  return map;
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeCodeInput(value) {
  return String(value || '').trim().toUpperCase().replace(/\s+/g, '');
}

function sessionTokenFor(creds) {
  return crypto
    .createHmac('sha256', creds.sessionSecret)
    .update(`enel-review-session:${creds.accessCode}`)
    .digest('hex');
}

function setSessionCookie(res, token) {
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800`
  );
}

function formatRecipientRow(row) {
  return {
    id: row.id,
    queueOrder: row.queueorder,
    batchNumber: row.batchnumber,
    positionInBatch: row.positioninbatch,
    sourceOrder: row.sourceorder,
    cohort: row.cohort,
    displayName: row.displaynamesnapshot || null,
    phone: row.resolvedphonee164 || null,
    lastOutgoing2026At: row.lastoutgoing2026at || null,
    reviewStatus: row.reviewstatus,
    reviewReason: row.reviewreason || '',
    reviewedAt: row.reviewedat || null,
    customMessage: row.custommessage || null,
    sendState: row.sendstate,
    relationCategory: row.relationcategory || null,
    tonePreference: row.tonepreference || null,
    personalizationNotes: row.personalizationnotes || '',
    draftMessage: row.draftmessage || null,
    draftUpdatedAt: row.draftupdatedat || null,
    draftAuthor: row.draftauthor || null,
    messageStatus: row.messagestatus || 'needs_brief',
    messageFeedback: row.messagefeedback || '',
    messageApprovedAt: row.messageapprovedat || null,
    attachMedia: Number(row.attachmedia || 0) === 1
  };
}

function createReviewApp({
  dbPool = pool,
  campaignId = DEFAULT_CAMPAIGN_ID,
  backupDir = path.resolve(process.env.USERPROFILE || '.', 'enel-session-archives', 'db-backups'),
  mediaDir = path.resolve(__dirname, '..', 'data', 'campaign-media'),
  dataRoot = path.resolve(__dirname, '..', 'data'),
  transcribeFn = null,
  allowLan = false,
  lanNoAuth = false,
  accessCredentialsPath = path.resolve(__dirname, '..', 'data', 'review-access.json'),
  getListenPort = () => Number(process.env.ENEL_REVIEW_PORT) || 3010,
  getClientIp = (req) => req.socket?.remoteAddress || req.ip || ''
} = {}) {
  const app = express();
  const inFlightTranscriptions = new Map();
  const credentials = allowLan ? loadOrCreateAccessCredentials(accessCredentialsPath) : null;
  const expectedSessionToken = credentials ? sessionTokenFor(credentials) : null;

  function isRequestAuthenticated(req) {
    const clientIp = getClientIp(req);
    if (isLoopbackIp(clientIp)) return true;
    if (!allowLan) return false;
    if (lanNoAuth) return true;
    const cookies = parseCookies(req.headers.cookie);
    return timingSafeEqualStr(cookies[SESSION_COOKIE], expectedSessionToken);
  }

  app.use((req, res, next) => {
    const clientIp = getClientIp(req);
    if (!isAllowedClientIp(clientIp)) {
      return res.sendStatus(403);
    }
    if (!allowLan && !isLoopbackIp(clientIp)) {
      return res.sendStatus(403);
    }
    if (!isAllowedHostHeader(req.headers.host, allowLan)) {
      return res.sendStatus(403);
    }
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'"
    );
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (!isSameHostOrigin(req.get('origin'), req.headers.host, allowLan) ||
          !isSameHostOrigin(req.get('referer'), req.headers.host, allowLan)) {
        return res.status(403).json({ error: 'Origine non autorisée' });
      }
    }
    next();
  });

  app.use(express.json({ limit: '16kb' }));

  app.get('/pair', (req, res) => {
    if (!allowLan || !credentials) return res.redirect('/');
    const submitted = normalizeCodeInput(req.query.code);
    if (!timingSafeEqualStr(submitted, normalizeCodeInput(credentials.accessCode))) {
      return res.status(401).send('Code d’accès invalide. Ouvre l’interface sur le PC pour scanner le QR.');
    }
    setSessionCookie(res, expectedSessionToken);
    return res.redirect('/');
  });

  app.post('/api/auth/login', (req, res) => {
    if (!allowLan || lanNoAuth || isLoopbackIp(getClientIp(req))) {
      return res.json({ ok: true, authenticated: true });
    }
    const submitted = normalizeCodeInput(req.body?.code);
    if (!timingSafeEqualStr(submitted, normalizeCodeInput(credentials.accessCode))) {
      return res.status(401).json({ error: 'Code d’accès incorrect.' });
    }
    setSessionCookie(res, expectedSessionToken);
    return res.json({ ok: true, authenticated: true });
  });

  app.get('/api/auth/status', (req, res) => {
    const isLocal = isLoopbackIp(getClientIp(req));
    res.json({
      authenticated: isRequestAuthenticated(req),
      isLocalhost: isLocal,
      lanEnabled: allowLan,
      lanAuthRequired: allowLan && !lanNoAuth
    });
  });

  app.get('/api/mobile-pairing', async (req, res) => {
    // Strictly loopback-only: never expose the LAN pairing code/QR to unauthenticated LAN devices.
    if (!isLoopbackIp(getClientIp(req))) {
      return res.status(403).json({ error: 'Réservé à l’écran local du PC.' });
    }
    const lanIp = detectLanIpv4();
    const port = getListenPort();
    if (!allowLan || !lanIp) {
      return res.json({
        lanEnabled: allowLan,
        lanIp: lanIp || null,
        lanUrl: lanIp ? `http://${lanIp}:${port}` : null,
        pairUrl: null,
        qrDataUrl: null,
        accessCode: null
      });
    }
    const lanUrl = `http://${lanIp}:${port}`;
    const pairUrl = lanNoAuth
      ? lanUrl
      : `${lanUrl}/pair?code=${encodeURIComponent(credentials.accessCode)}`;
    const qrDataUrl = await QRCode.toDataURL(pairUrl, { width: 240, margin: 1 });
    return res.json({
      lanEnabled: true,
      lanAuthRequired: !lanNoAuth,
      lanIp,
      lanUrl,
      pairUrl,
      qrDataUrl,
      accessCode: lanNoAuth ? null : credentials.accessCode
    });
  });

  app.use('/api', (req, res, next) => {
    if (req.path === '/auth/login' || req.path === '/auth/status' || req.path === '/mobile-pairing') {
      return next();
    }
    if (!isRequestAuthenticated(req)) {
      return res.status(401).json({ error: 'Accès mobile protégé. Scanne le QR sur le PC ou saisis le code.' });
    }
    next();
  });

  app.get('/api/overview', (req, res) => {
    const summary = getCampaignSummary(dbPool, campaignId);
    if (!summary) {
      return res.status(404).json({ error: 'Campagne introuvable dans la base locale.' });
    }
    const defaultMessage = getCampaignDefaultMessage(dbPool, campaignId);
    const resumeNamed = getResumeCursor(dbPool, campaignId, { cohort: 'named_first' });
    const resumeUnnamed = getResumeCursor(dbPool, campaignId, { cohort: 'unnamed_deferred' });

    res.json({
      standalone: true,
      whatsappProcessActive: false,
      sendAuthorized: summary.sendAuthorized,
      isLocalhost: isLoopbackIp(getClientIp(req)),
      lanEnabled: allowLan,
      campaign: {
        ...summary,
        defaultMessage
      },
      resume: {
        named_first: resumeNamed,
        unnamed_deferred: resumeUnnamed
      }
    });
  });

  app.get('/api/batch', (req, res) => {
    const cohort = ALLOWED_COHORTS.has(req.query.cohort) ? req.query.cohort : 'named_first';
    const summary = getCampaignSummary(dbPool, campaignId);
    if (!summary) {
      return res.status(404).json({ error: 'Campagne introuvable.' });
    }
    const cohortBatches = summary.batches.filter(b => b.cohort === cohort);
    const maxBatch = cohortBatches.length || 1;
    const requested = req.query.batch ? Number(req.query.batch) : null;
    const resume = getResumeCursor(dbPool, campaignId, { cohort });
    const defaultBatch = resume.nextForReview ? resume.nextForReview.batchNumber : 1;
    const batchNumber = Number.isInteger(requested) && requested >= 1 && requested <= maxBatch
      ? requested
      : defaultBatch;

    const batchMeta = cohortBatches.find(b => b.batchNumber === batchNumber) || null;
    const rows = listBatchRecipients(dbPool, campaignId, { cohort, batchNumber });

    res.json({
      cohort,
      batchNumber,
      totalBatches: maxBatch,
      batch: batchMeta,
      hasNextBatch: batchNumber < maxBatch,
      hasPrevBatch: batchNumber > 1,
      nextBatchNumber: batchNumber < maxBatch ? batchNumber + 1 : null,
      prevBatchNumber: batchNumber > 1 ? batchNumber - 1 : null,
      items: rows.map(formatRecipientRow)
    });
  });

  app.get('/api/search', (req, res) => {
    const cohort = ALLOWED_COHORTS.has(req.query.cohort) ? req.query.cohort : 'named_first';
    const query = typeof req.query.q === 'string' ? req.query.q : '';
    const reviewStatus = typeof req.query.status === 'string' && req.query.status !== 'all'
      ? req.query.status
      : null;
    const rows = searchCampaignRecipients(dbPool, campaignId, { cohort, query, reviewStatus });
    res.json({
      cohort,
      total: rows.length,
      items: rows.map(formatRecipientRow)
    });
  });

  app.post('/api/recipients/:id/decision', (req, res) => {
    const recipientId = Number(req.params.id);
    if (!Number.isInteger(recipientId) || recipientId < 1) {
      return res.status(400).json({ error: 'Identifiant contact invalide.' });
    }
    const { decision, reason, customMessage } = req.body || {};
    if (typeof decision !== 'string') {
      return res.status(400).json({ error: 'Décision requise.' });
    }
    const cleanReason = typeof reason === 'string' && reason.trim()
      ? reason.trim().slice(0, 300)
      : null;
    const actor = isLoopbackIp(getClientIp(req)) ? 'operator_web_ui' : 'operator_mobile_lan';
    try {
      const result = recordRecipientDecision(dbPool, {
        campaignId,
        recipientId,
        decision,
        reason: cleanReason,
        actor,
        customMessage: customMessage === undefined ? undefined : (customMessage ? String(customMessage).trim().slice(0, 4000) : null)
      });
      const updatedSummary = getCampaignSummary(dbPool, campaignId);
      const updatedRow = dbPool.querySync(
        `SELECT r.id, r.queueOrder, r.batchNumber, r.positionInBatch, r.sourceOrder,
                r.cohort, r.contactId, r.sourceChatId, r.displayNameSnapshot,
                r.resolvedPhoneE164, r.lastOutgoing2026At, r.reviewStatus, r.reviewReason,
                r.reviewedAt, r.customMessage, r.sendState, r.activeAttemptId, r.sentMessageId
           FROM CampaignRecipients r
          WHERE r.id = $1 AND r.campaignId = $2`,
        [recipientId, campaignId]
      ).rows[0];
      res.json({
        ok: true,
        result,
        item: updatedRow ? formatRecipientRow(updatedRow) : null,
        totals: updatedSummary ? updatedSummary.totals : null,
        batches: updatedSummary ? updatedSummary.batches : null
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/recipients/:id/message', (req, res) => {
    const recipientId = Number(req.params.id);
    if (!Number.isInteger(recipientId) || recipientId < 1) {
      return res.status(400).json({ error: 'Identifiant contact invalide.' });
    }
    const { customMessage } = req.body || {};
    const actor = isLoopbackIp(getClientIp(req)) ? 'operator_web_ui' : 'operator_mobile_lan';
    try {
      const result = updateRecipientCustomMessage(dbPool, {
        campaignId,
        recipientId,
        customMessage: customMessage === undefined ? null : customMessage,
        actor
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/campaign/message', (req, res) => {
    const { defaultMessage } = req.body || {};
    const actor = isLoopbackIp(getClientIp(req)) ? 'operator_web_ui' : 'operator_mobile_lan';
    try {
      const result = updateCampaignDefaultMessage(dbPool, campaignId, defaultMessage, { actor });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/personalization', (req, res) => {
    const messageStatus = typeof req.query.status === 'string' && req.query.status !== 'all'
      ? req.query.status
      : null;
    const relationCategory = typeof req.query.relation === 'string' && req.query.relation !== 'all'
      ? req.query.relation
      : null;
    const query = typeof req.query.q === 'string' ? req.query.q : '';
    const summary = getCampaignSummary(dbPool, campaignId);
    if (!summary) {
      return res.status(404).json({ error: 'Campagne introuvable.' });
    }
    const { rows, counts } = listApprovedForPersonalization(dbPool, campaignId, {
      messageStatus,
      relationCategory,
      query
    });
    const mediaConfig = getCampaignMediaConfig(dbPool, campaignId);
    res.json({
      standalone: true,
      whatsappProcessActive: false,
      sendAuthorized: summary.sendAuthorized,
      isLocalhost: isLoopbackIp(getClientIp(req)),
      lanEnabled: allowLan,
      defaultMessage: getCampaignDefaultMessage(dbPool, campaignId),
      defaultMediaFile: mediaConfig.defaultMediaFile,
      counts,
      items: rows.map(formatRecipientRow)
    });
  });

  app.get('/api/media', (req, res) => {
    const absMediaDir = path.resolve(mediaDir);
    let files = [];
    if (fs.existsSync(absMediaDir)) {
      files = fs.readdirSync(absMediaDir)
        .filter(f => /^[a-zA-Z0-9._-]+\.(?:jpg|jpeg|png|webp)$/i.test(f))
        .sort()
        .map(name => ({
          name,
          url: `/api/media/${encodeURIComponent(name)}`,
          label: name.includes('chaleureux')
            ? 'Carte 1 · Chaleureux (ivoire & doré)'
            : (name.includes('sobre') ? 'Carte 2 · Sobre (bleu nuit & or)' : name)
        }));
    }
    const { defaultMediaFile } = getCampaignMediaConfig(dbPool, campaignId);
    res.json({ defaultMediaFile, files });
  });

  app.get('/api/media/:filename', (req, res) => {
    const filename = String(req.params.filename || '');
    if (!/^[a-zA-Z0-9._-]+\.(?:jpg|jpeg|png|webp)$/i.test(filename)) {
      return res.status(400).json({ error: 'Fichier média invalide.' });
    }
    const absRoot = path.resolve(mediaDir);
    const fullPath = path.resolve(absRoot, filename);
    if (!fullPath.startsWith(absRoot + path.sep) || !fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'Image introuvable.' });
    }
    res.sendFile(fullPath);
  });

  app.post('/api/campaign/media', (req, res) => {
    const { defaultMediaFile, applyToAllApproved } = req.body || {};
    const actor = isLoopbackIp(getClientIp(req)) ? 'operator_web_ui' : 'operator_mobile_lan';
    if (defaultMediaFile) {
      const absRoot = path.resolve(mediaDir);
      const fullPath = path.resolve(absRoot, String(defaultMediaFile));
      if (!fullPath.startsWith(absRoot + path.sep) || !fs.existsSync(fullPath)) {
        return res.status(400).json({ error: 'Image sélectionnée introuvable.' });
      }
    }
    try {
      const result = setCampaignDefaultMedia(dbPool, campaignId, defaultMediaFile || null, {
        applyToAllApproved: applyToAllApproved !== false,
        actor
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/recipients/:id/attach-media', (req, res) => {
    const recipientId = Number(req.params.id);
    if (!Number.isInteger(recipientId) || recipientId < 1) {
      return res.status(400).json({ error: 'Identifiant contact invalide.' });
    }
    const { attachMedia } = req.body || {};
    const actor = isLoopbackIp(getClientIp(req)) ? 'operator_web_ui' : 'operator_mobile_lan';
    try {
      const result = setRecipientAttachMedia(dbPool, {
        campaignId,
        recipientId,
        attachMedia: Boolean(attachMedia),
        actor
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/validate/bulk-approve', (req, res) => {
    const actor = isLoopbackIp(getClientIp(req)) ? 'operator_web_ui' : 'operator_mobile_lan';
    try {
      const result = bulkApproveDraftedMessages(dbPool, campaignId, { actor });
      const updated = listApprovedForPersonalization(dbPool, campaignId);
      res.json({ ok: true, ...result, counts: updated.counts });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  const DEFAULT_REPLIES_SINCE = Math.floor(Date.parse('2027-01-01T22:10:00.000Z') / 1000);

  function loadRecentReplies(sinceUnix = DEFAULT_REPLIES_SINCE) {
    const rows = dbPool.querySync(
      `SELECT m.id, m.chatId, m.fromMe, m.timestamp, m.body, m.messageType,
              COALESCE(r.displayNameSnapshot, c.name) AS displayname,
              r.id AS recipientid, r.sendState AS campaignsendstate,
              a.mimeType, a.byteSize, a.status AS mediastatus, a.filePath,
              t.transcriptText, t.language AS transcriptlang, t.asrEngine
         FROM Messages m
         LEFT JOIN Contacts c ON c.id = m.chatId
         LEFT JOIN CampaignRecipients r
           ON r.contactId = m.chatId AND r.campaignId = $1
         LEFT JOIN Attachments a
           ON a.id = (SELECT MAX(a2.id) FROM Attachments a2 WHERE a2.messageId = m.id)
         LEFT JOIN Transcripts t
           ON t.id = (SELECT MAX(t2.id) FROM Transcripts t2 WHERE t2.messageId = m.id)
        WHERE m.timestamp >= $2
          AND m.chatId NOT LIKE '%@g.us'
          AND COALESCE(m.messageType, 'chat') NOT IN ('protocol', 'notification_template', 'e2e_notification')
        ORDER BY m.timestamp ASC`,
      [campaignId, sinceUnix]
    ).rows;

    const convMap = new Map();
    let untranscribedIncomingAudio = 0;

    for (const row of rows) {
      const isAudio = ['ptt', 'audio'].includes(row.messagetype) || String(row.mimetype || '').startsWith('audio/');
      const audioAvailable = isAudio && row.mediastatus === 'saved' && Boolean(row.filepath) && fs.existsSync(row.filepath);
      if (audioAvailable && !row.fromme && !row.transcripttext) {
        untranscribedIncomingAudio++;
      }

      let conv = convMap.get(row.chatid);
      if (!conv) {
        const isCampaign = ['server_acknowledged', 'delivered'].includes(row.campaignsendstate);
        conv = {
          chatId: row.chatid,
          recipientId: row.recipientid || null,
          displayName: row.displayname || 'Contact',
          isCampaignContact: isCampaign,
          lastTimestamp: Number(row.timestamp || 0),
          hasIncoming: false,
          hasAudio: false,
          untranscribedCount: 0,
          messages: []
        };
        convMap.set(row.chatid, conv);
      }

      if (!row.fromme) conv.hasIncoming = true;
      if (isAudio) conv.hasAudio = true;
      if (audioAvailable && !row.fromme && !row.transcripttext) conv.untranscribedCount++;
      if (Number(row.timestamp || 0) > conv.lastTimestamp) conv.lastTimestamp = Number(row.timestamp || 0);

      conv.messages.push({
        id: row.id,
        fromMe: Boolean(row.fromme),
        timestamp: Number(row.timestamp || 0),
        type: row.messagetype || 'chat',
        body: row.body || '',
        isAudio,
        audioAvailable,
        audioUrl: audioAvailable ? `/api/audio/${encodeURIComponent(row.id)}/file` : null,
        mimeType: row.mimetype || null,
        byteSize: row.bytesize ? Number(row.bytesize) : null,
        transcript: row.transcripttext || null,
        transcriptLanguage: row.transcriptlang || null,
        asrEngine: row.asrengine || null
      });
    }

    const conversations = [...convMap.values()]
      .filter(c => c.hasIncoming)
      .sort((a, b) => b.lastTimestamp - a.lastTimestamp);

    return {
      whisperAvailable: hasWhisper(),
      totalConversations: conversations.length,
      campaignReplyCount: conversations.filter(c => c.isCampaignContact).length,
      untranscribedIncomingAudio,
      conversations
    };
  }

  app.get('/api/replies', (req, res) => {
    const since = req.query.since ? Number(req.query.since) : DEFAULT_REPLIES_SINCE;
    const safeSince = Number.isFinite(since) && since > 0 ? Math.floor(since) : DEFAULT_REPLIES_SINCE;
    res.json(loadRecentReplies(safeSince));
  });

  app.get('/api/audio/:messageId/file', (req, res) => {
    const messageId = String(req.params.messageId || '');
    const row = dbPool.querySync(
      `SELECT a.filePath, a.mimeType
         FROM Attachments a
        WHERE a.messageId = $1 AND a.status = 'saved' AND a.filePath IS NOT NULL
        ORDER BY a.id DESC
        LIMIT 1`,
      [messageId]
    ).rows[0];
    if (!row || !row.filepath) {
      return res.status(404).json({ error: 'Fichier audio introuvable.' });
    }
    const absRoot = path.resolve(dataRoot);
    const fullPath = path.resolve(row.filepath);
    if (!fullPath.startsWith(absRoot + path.sep) || !fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'Fichier audio absent.' });
    }
    res.type((row.mimetype || 'audio/ogg').split(';')[0]);
    res.sendFile(fullPath);
  });

  app.post('/api/audio/:messageId/transcribe', async (req, res) => {
    const messageId = String(req.params.messageId || '');
    const force = req.body?.force === true;
    const actor = isLoopbackIp(getClientIp(req)) ? 'operator_web_ui' : 'operator_mobile_lan';
    try {
      let promise = inFlightTranscriptions.get(messageId);
      if (!promise) {
        promise = transcribeMessageById(messageId, {
          dbPool,
          force,
          actor,
          mediaRoot: dataRoot,
          ...(transcribeFn ? { transcribeFn } : {})
        }).finally(() => inFlightTranscriptions.delete(messageId));
        inFlightTranscriptions.set(messageId, promise);
      }
      const result = await promise;
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/replies/transcribe-recent', async (req, res) => {
    const actor = isLoopbackIp(getClientIp(req)) ? 'operator_web_ui' : 'operator_mobile_lan';
    const data = loadRecentReplies(DEFAULT_REPLIES_SINCE);
    const targets = [];
    for (const conv of data.conversations) {
      for (const msg of conv.messages) {
        if (msg.audioAvailable && !msg.fromMe && !msg.transcript) {
          targets.push(msg.id);
        }
      }
    }
    const results = [];
    for (const messageId of targets) {
      try {
        const out = await transcribeMessageById(messageId, {
          dbPool,
          actor,
          mediaRoot: dataRoot,
          ...(transcribeFn ? { transcribeFn } : {})
        });
        results.push({ messageId, ok: true, language: out.language });
      } catch (err) {
        results.push({ messageId, ok: false, error: err.message });
      }
    }
    res.json({
      ok: true,
      processed: results.length,
      succeeded: results.filter(r => r.ok).length,
      results
    });
  });

  app.post('/api/recipients/:id/brief', (req, res) => {
    const recipientId = Number(req.params.id);
    if (!Number.isInteger(recipientId) || recipientId < 1) {
      return res.status(400).json({ error: 'Identifiant contact invalide.' });
    }
    const { relationCategory, tonePreference, personalizationNotes } = req.body || {};
    const actor = isLoopbackIp(getClientIp(req)) ? 'operator_web_ui' : 'operator_mobile_lan';
    try {
      const result = saveRecipientBrief(dbPool, {
        campaignId,
        recipientId,
        relationCategory,
        tonePreference,
        personalizationNotes,
        actor
      });
      const updated = listApprovedForPersonalization(dbPool, campaignId);
      const itemRow = updated.rows.find(r => r.id === recipientId);
      res.json({
        ok: true,
        result,
        item: itemRow ? formatRecipientRow(itemRow) : null,
        counts: updated.counts
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/recipients/:id/message-decision', (req, res) => {
    const recipientId = Number(req.params.id);
    if (!Number.isInteger(recipientId) || recipientId < 1) {
      return res.status(400).json({ error: 'Identifiant contact invalide.' });
    }
    const { action, draftMessage, finalMessage, feedback } = req.body || {};
    const actor = isLoopbackIp(getClientIp(req)) ? 'operator_web_ui' : 'operator_mobile_lan';
    try {
      let result;
      if (action === 'save_draft') {
        result = saveRecipientDraft(dbPool, {
          campaignId,
          recipientId,
          draftMessage,
          actor
        });
      } else {
        result = decideRecipientMessage(dbPool, {
          campaignId,
          recipientId,
          action,
          finalMessage,
          feedback,
          actor
        });
      }
      const updated = listApprovedForPersonalization(dbPool, campaignId);
      const itemRow = updated.rows.find(r => r.id === recipientId);
      res.json({
        ok: true,
        result,
        item: itemRow ? formatRecipientRow(itemRow) : null,
        counts: updated.counts
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/backup', async (req, res) => {
    const actor = isLoopbackIp(getClientIp(req)) ? 'operator_web_ui' : 'operator_mobile_lan';
    try {
      const result = await backupDatabase(dbPool, backupDir, {
        label: 'enel-review',
        actor
      });
      res.json({
        ok: true,
        backupFile: path.basename(result.backupPath),
        bytes: result.manifest.bytes,
        sha256Prefix: result.manifest.sha256.slice(0, 16),
        integrity: result.manifest.integrity
      });
    } catch (err) {
      res.status(500).json({ error: 'Échec de la sauvegarde locale.' });
    }
  });

  app.use(express.static(path.join(__dirname, '..', 'public', 'review'), { index: 'index.html' }));

  return app;
}

async function startReviewServer({
  port = Number(process.env.ENEL_REVIEW_PORT) || 3010,
  allowLan = process.env.ENEL_REVIEW_LAN !== 'false',
  lanNoAuth = process.env.ENEL_REVIEW_LAN_NO_AUTH === 'true',
  host = process.env.ENEL_REVIEW_HOST || (process.env.ENEL_REVIEW_LAN !== 'false' ? '0.0.0.0' : '127.0.0.1'),
  dbPool = pool,
  campaignId = DEFAULT_CAMPAIGN_ID
} = {}) {
  await setupDb(dbPool);
  let boundPort = port;
  const app = createReviewApp({
    dbPool,
    campaignId,
    allowLan,
    lanNoAuth,
    getListenPort: () => boundPort
  });
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      boundPort = server.address().port;
      const localUrl = `http://127.0.0.1:${boundPort}`;
      const lanIp = allowLan ? detectLanIpv4() : null;
      const lanUrl = lanIp ? `http://${lanIp}:${boundPort}` : null;
      console.log(`ENEL Review UI (standalone, sans WhatsApp) sur ${localUrl}`);
      if (lanUrl) {
        console.log(`Accès téléphone Wi-Fi privé : ${lanUrl} (auth=${lanNoAuth ? 'off' : 'code/QR local'})`);
      }
      resolve({ server, port: boundPort, url: localUrl, lanUrl });
    });
    server.on('error', reject);
  });
}

if (require.main === module) {
  startReviewServer()
    .then(({ url }) => {
      if (process.stdin.isTTY && process.stdout.isTTY && process.env.ENEL_NO_BROWSER !== 'true') {
        const { spawn } = require('child_process');
        const opener = spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' });
        opener.on('error', () => {});
        opener.unref();
      }
    })
    .catch((err) => {
      console.error('Impossible de démarrer l’interface de revue :', err.message);
      process.exit(1);
    });
}

module.exports = {
  createReviewApp,
  startReviewServer,
  formatRecipientRow,
  isPrivateIpv4,
  isLoopbackIp,
  detectLanIpv4
};
