const fs = require('fs');
const path = require('path');
const { waitForServerAck } = require('./sendOnce');
const {
  phoneToDigits,
  getCampaignMediaConfig,
  prepareSendAttempt,
  markAttemptInProgress,
  markAttemptAcknowledged,
  markAttemptFailed,
  markAttemptUncertain,
  recoverInterruptedAttempts
} = require('./campaignStore');

function listReadyToSend(dbPool, campaignId = 'new-year-2027') {
  return dbPool.querySync(
    `SELECT r.id, r.campaignId, r.contactId, r.batchNumber, r.queueOrder,
            r.resolvedPhoneE164, r.customMessage, r.attachMedia,
            r.reviewStatus, r.messageStatus, r.sendState
       FROM CampaignRecipients r
      WHERE r.campaignId = $1
        AND r.reviewStatus = 'approved'
        AND r.messageStatus = 'message_approved'
        AND r.sendState = 'not_started'
        AND r.customMessage IS NOT NULL
        AND trim(r.customMessage) <> ''
      ORDER BY r.cohort ASC, r.queueOrder ASC`,
    [campaignId]
  ).rows;
}

function resolveMediaPath(mediaDir, filename) {
  if (!filename) return null;
  if (!/^[a-zA-Z0-9._-]+\.(?:jpg|jpeg|png|webp)$/i.test(filename)) return null;
  const root = path.resolve(mediaDir);
  const full = path.resolve(root, filename);
  if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) return null;
  return full;
}

async function sendSingleApprovedRecipient({
  client,
  dbPool,
  campaignId = 'new-year-2027',
  recipientId,
  mediaDir = path.resolve(__dirname, '..', 'data', 'campaign-media'),
  loadMedia = null,
  ackTimeoutMs = 20000,
  actor = 'campaign_sender'
}) {
  const rec = dbPool.querySync(
    `SELECT id, resolvedPhoneE164, customMessage, attachMedia, reviewStatus, messageStatus, sendState
       FROM CampaignRecipients
      WHERE id = $1 AND campaignId = $2`,
    [recipientId, campaignId]
  ).rows[0];
  if (!rec) throw new Error(`Recipient ${recipientId} not found`);
  if (rec.messagestatus !== 'message_approved') {
    throw new Error(`Recipient ${recipientId} message is not validated (messageStatus=${rec.messagestatus})`);
  }

  const messageText = String(rec.custommessage || '').trim();
  if (!messageText) throw new Error(`Recipient ${recipientId} has no approved message text`);

  const digits = phoneToDigits(rec.resolvedphonee164);
  if (!digits) throw new Error(`Recipient ${recipientId} has no verified phone number`);

  const mediaConfig = getCampaignMediaConfig(dbPool, campaignId);
  const mediaPath = Number(rec.attachmedia || 0) === 1
    ? resolveMediaPath(mediaDir, mediaConfig.defaultMediaFile)
    : null;

  const prepared = prepareSendAttempt(dbPool, {
    campaignId,
    recipientId,
    messageText,
    actor
  });

  let dispatched = false;
  try {
    const numberId = await client.getNumberId(digits);
    if (!numberId || !numberId._serialized) {
      markAttemptFailed(dbPool, prepared.attemptId, {
        errorCode: 'WHATSAPP_NUMBER_NOT_FOUND',
        errorMessage: 'Numéro WhatsApp introuvable avant émission',
        ackCode: -1,
        actor
      });
      return { recipientId, attemptId: prepared.attemptId, status: 'failed', reason: 'WHATSAPP_NUMBER_NOT_FOUND' };
    }

    let mediaObj = null;
    if (mediaPath) {
      const loader = loadMedia || ((p) => {
        const { MessageMedia } = require('whatsapp-web.js');
        return MessageMedia.fromFilePath(p);
      });
      mediaObj = loader(mediaPath);
    }

    markAttemptInProgress(dbPool, prepared.attemptId, { actor });
    dispatched = true;

    const sent = mediaObj
      ? await client.sendMessage(numberId._serialized, mediaObj, { caption: messageText, waitUntilMsgSent: true })
      : await client.sendMessage(numberId._serialized, messageText, { waitUntilMsgSent: true });

    if (!sent) {
      markAttemptUncertain(dbPool, prepared.attemptId, {
        errorCode: 'NO_SEND_RESULT',
        errorMessage: 'Aucun résultat retourné par WhatsApp ; vérifier avant tout nouvel essai',
        actor
      });
      return { recipientId, attemptId: prepared.attemptId, status: 'uncertain' };
    }

    const whatsappMessageId = sent.id?._serialized || null;
    try {
      const ackCode = await waitForServerAck(client, sent, ackTimeoutMs);
      const ackRes = markAttemptAcknowledged(dbPool, prepared.attemptId, {
        whatsappMessageId,
        ackCode,
        actor
      });
      return {
        recipientId,
        attemptId: prepared.attemptId,
        status: ackRes.status,
        ackCode,
        withMedia: Boolean(mediaObj)
      };
    } catch (ackErr) {
      markAttemptUncertain(dbPool, prepared.attemptId, {
        errorCode: 'ACK_TIMEOUT_OR_ERROR',
        errorMessage: ackErr.message || 'Accusé serveur absent ; vérifier WhatsApp avant toute relance',
        whatsappMessageId,
        actor
      });
      return { recipientId, attemptId: prepared.attemptId, status: 'uncertain' };
    }
  } catch (err) {
    if (!dispatched) {
      markAttemptFailed(dbPool, prepared.attemptId, {
        errorCode: 'PRE_DISPATCH_ERROR',
        errorMessage: err.message || 'Erreur avant émission',
        ackCode: -1,
        actor
      });
      return { recipientId, attemptId: prepared.attemptId, status: 'failed' };
    }
    markAttemptUncertain(dbPool, prepared.attemptId, {
      errorCode: 'DISPATCH_EXCEPTION',
      errorMessage: err.message || 'Exception pendant émission ; vérifier WhatsApp avant toute relance',
      actor
    });
    return { recipientId, attemptId: prepared.attemptId, status: 'uncertain' };
  }
}

async function runAuthorizedBulkSend({
  client,
  dbPool,
  campaignId = 'new-year-2027',
  mediaDir = path.resolve(__dirname, '..', 'data', 'campaign-media'),
  loadMedia = null,
  ackTimeoutMs = 20000,
  minDelayMs = 4000,
  maxDelayMs = 8000,
  sleepFn = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  onProgress = null
}) {
  const camp = dbPool.querySync('SELECT id, sendAuthorized FROM Campaigns WHERE id = $1', [campaignId]).rows[0];
  if (!camp || camp.sendauthorized !== 1) {
    throw new Error('Envoi en bloc refusé : Campaigns.sendAuthorized n’est pas activé.');
  }

  const recovery = recoverInterruptedAttempts(dbPool, { actor: 'campaign_sender' });
  const queue = listReadyToSend(dbPool, campaignId);
  const results = [];
  let disconnected = false;
  const onDisconnected = () => { disconnected = true; };
  if (typeof client.on === 'function') {
    client.on('disconnected', onDisconnected);
  }

  try {
    for (let i = 0; i < queue.length; i++) {
      if (disconnected) break;
      const rec = queue[i];
      const outcome = await sendSingleApprovedRecipient({
        client,
        dbPool,
        campaignId,
        recipientId: rec.id,
        mediaDir,
        loadMedia,
        ackTimeoutMs
      });
      results.push(outcome);
      if (typeof onProgress === 'function') {
        onProgress({ index: i + 1, total: queue.length, outcome });
      }
      if (i < queue.length - 1 && maxDelayMs > 0 && !disconnected) {
        const span = Math.max(0, maxDelayMs - minDelayMs);
        const waitMs = minDelayMs + Math.floor(Math.random() * (span + 1));
        if (waitMs > 0) await sleepFn(waitMs);
      }
    }
  } finally {
    if (typeof client.removeListener === 'function') {
      client.removeListener('disconnected', onDisconnected);
    }
  }

  return {
    campaignId,
    recovery,
    stoppedEarlyDisconnected: disconnected,
    totalQueued: queue.length,
    attempted: results.length,
    acknowledged: results.filter(r => r.status === 'server_acknowledged' || r.status === 'delivered').length,
    uncertain: results.filter(r => r.status === 'uncertain').length,
    failed: results.filter(r => r.status === 'failed').length,
    results
  };
}

async function runCli() {
  if (!process.argv.includes('--execute-authorized-send')) {
    throw new Error('Flag --execute-authorized-send requis pour déclencher un envoi réel autorisé.');
  }
  const campaignId = 'new-year-2027';
  const { pool } = require('./db');
  const setupDb = require('./setupDb');
  const { setCampaignSendAuthorization, setBatchSendAuthorization } = require('./campaignStore');
  const { Client, LocalAuth } = require('whatsapp-web.js');
  const { clientOptions, createPreservingAuth } = require('./sendUi');
  const { acquireLock } = require('./lock');

  await setupDb(pool);
  const queue = listReadyToSend(pool, campaignId);
  if (queue.length === 0) {
    console.log(JSON.stringify({ message: 'No validated unsent recipients to send.', attempted: 0 }));
    await pool.end();
    return;
  }

  const batchNums = [...new Set(queue.map(r => r.batchnumber))].sort((a, b) => a - b);
  acquireLock();

  const client = new Client({
    ...clientOptions(),
    authStrategy: createPreservingAuth(LocalAuth, { dataPath: path.resolve(__dirname, '..', '.wwebjs_auth') })
  });

  try {
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout connexion WhatsApp (90s)')), 90000);
      const done = (err) => { clearTimeout(timer); if (err) reject(err); else resolve(); };
      client.once('ready', () => done());
      client.once('auth_failure', () => done(new Error('Authentification WhatsApp échouée')));
      client.once('qr', () => done(new Error('Authentification QR requise ; aucun envoi effectué')));
      client.initialize().catch(done);
    });
    await ready;
    console.log(`WhatsApp ready. Starting authorized send for ${queue.length} validated message(s)...`);

    setCampaignSendAuthorization(pool, campaignId, true, { actor: 'operator_confirmed_go' });
    for (const batchNumber of batchNums) {
      setBatchSendAuthorization(pool, {
        campaignId,
        cohort: 'named_first',
        batchNumber,
        authorized: true,
        actor: 'operator_confirmed_go'
      });
    }

    const report = await runAuthorizedBulkSend({
      client,
      dbPool: pool,
      campaignId,
      ackTimeoutMs: 30000,
      minDelayMs: 3500,
      maxDelayMs: 6500,
      onProgress: ({ index, total, outcome }) => {
        console.log(JSON.stringify({
          progress: `${index}/${total}`,
          recipientId: outcome.recipientId,
          attemptId: outcome.attemptId,
          status: outcome.status,
          ackCode: outcome.ackCode ?? null,
          withMedia: Boolean(outcome.withMedia)
        }));
      }
    });

    console.log('BULK_SEND_REPORT:', JSON.stringify(report, null, 2));
  } finally {
    // Always re-lock campaign and batches after run so no accidental resend can occur
    try {
      for (const batchNumber of batchNums) {
        setBatchSendAuthorization(pool, {
          campaignId,
          cohort: 'named_first',
          batchNumber,
          authorized: false,
          actor: 'auto_relock_after_send'
        });
      }
      setCampaignSendAuthorization(pool, campaignId, false, { actor: 'auto_relock_after_send' });
    } catch (_) {
      // ignore relock errors if DB closed
    }
    await client.destroy().catch(() => {});
    await pool.end().catch(() => {});
  }
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error('Authorized bulk send aborted:', err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  listReadyToSend,
  resolveMediaPath,
  sendSingleApprovedRecipient,
  runAuthorizedBulkSend
};
