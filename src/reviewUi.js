const express = require('express');
const path = require('path');
const { pool } = require('./db');
const setupDb = require('./setupDb');
const {
  getCampaignSummary,
  listBatchRecipients,
  searchCampaignRecipients,
  getCampaignDefaultMessage,
  updateCampaignDefaultMessage,
  updateRecipientCustomMessage,
  recordRecipientDecision,
  getResumeCursor
} = require('./campaignStore');
const { backupDatabase } = require('./storageBackup');

const DEFAULT_CAMPAIGN_ID = 'new-year-2027';
const ALLOWED_COHORTS = new Set(['named_first', 'unnamed_deferred']);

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
    sendState: row.sendstate
  };
}

function isLocalOrigin(value) {
  if (!value) return true;
  try {
    const parsed = new URL(value);
    return ['127.0.0.1', 'localhost'].includes(parsed.hostname);
  } catch (_) {
    return false;
  }
}

function createReviewApp({
  dbPool = pool,
  campaignId = DEFAULT_CAMPAIGN_ID,
  backupDir = path.resolve(process.env.USERPROFILE || '.', 'enel-session-archives', 'db-backups')
} = {}) {
  const app = express();

  app.use((req, res, next) => {
    const host = (req.headers.host || '').split(':')[0];
    if (!['127.0.0.1', 'localhost'].includes(host)) {
      return res.sendStatus(403);
    }
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'"
    );
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (!isLocalOrigin(req.get('origin')) || !isLocalOrigin(req.get('referer'))) {
        return res.status(403).json({ error: 'Origine non autorisée' });
      }
    }
    next();
  });

  app.use(express.json({ limit: '16kb' }));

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
    try {
      const result = recordRecipientDecision(dbPool, {
        campaignId,
        recipientId,
        decision,
        reason: cleanReason,
        actor: 'operator_web_ui',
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
    try {
      const result = updateRecipientCustomMessage(dbPool, {
        campaignId,
        recipientId,
        customMessage: customMessage === undefined ? null : customMessage,
        actor: 'operator_web_ui'
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/campaign/message', (req, res) => {
    const { defaultMessage } = req.body || {};
    try {
      const result = updateCampaignDefaultMessage(dbPool, campaignId, defaultMessage, {
        actor: 'operator_web_ui'
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/backup', async (req, res) => {
    try {
      const result = await backupDatabase(dbPool, backupDir, {
        label: 'enel-review',
        actor: 'operator_web_ui'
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
  host = '127.0.0.1',
  dbPool = pool,
  campaignId = DEFAULT_CAMPAIGN_ID
} = {}) {
  await setupDb(dbPool);
  const app = createReviewApp({ dbPool, campaignId });
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      const actualPort = server.address().port;
      console.log(`ENEL Review UI (standalone, sans WhatsApp) sur http://${host}:${actualPort}`);
      resolve({ server, port: actualPort, url: `http://${host}:${actualPort}` });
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

module.exports = { createReviewApp, startReviewServer, formatRecipientRow };
