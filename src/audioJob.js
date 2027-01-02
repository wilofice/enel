const fs = require('fs');
const path = require('path');
const { pool } = require('./db');
const asr = require('./asr');
const config = require('./config');
const { recordAuditEvent } = require('./auditLog');

let running = false;
let currentProcess = null;

function isUnderMediaRoot(filePath, mediaRoot = path.resolve(__dirname, '..', config.baseFolder || 'data')) {
  if (!filePath) return false;
  const resolved = path.resolve(filePath);
  return resolved.startsWith(path.resolve(mediaRoot) + path.sep);
}

async function transcribeMessageById(messageId, {
  dbPool = pool,
  language = process.env.ENEL_ASR_LANGUAGE || 'fr',
  model = process.env.ENEL_WHISPER_MODEL || 'small',
  force = false,
  actor = 'operator',
  mediaRoot = path.resolve(__dirname, '..', config.baseFolder || 'data'),
  transcribeFn = asr.transcribe
} = {}) {
  if (!messageId) throw new Error('messageId requis');

  if (!force) {
    const existing = await dbPool.query(
      `SELECT id, messageId, transcriptText, asrEngine, language, languageConfidence
         FROM Transcripts
        WHERE messageId = $1
        ORDER BY id DESC
        LIMIT 1`,
      [messageId]
    );
    if (existing.rowCount > 0) {
      const row = existing.rows[0];
      return {
        cached: true,
        messageId,
        text: row.transcripttext,
        language: row.language || null,
        languageConfidence: row.languageconfidence ?? null,
        asrEngine: row.asrengine || 'local'
      };
    }
  }

  const att = await dbPool.query(
    `SELECT a.filePath, a.mimeType, a.status
       FROM Attachments a
      WHERE a.messageId = $1 AND a.status = 'saved' AND a.filePath IS NOT NULL
      ORDER BY a.id DESC
      LIMIT 1`,
    [messageId]
  );
  if (att.rowCount === 0) {
    throw new Error('Fichier audio sauvegardé introuvable pour ce message.');
  }
  const filePath = att.rows[0].filepath;
  if (!isUnderMediaRoot(filePath, mediaRoot) || !fs.existsSync(filePath)) {
    throw new Error('Fichier audio absent sur le disque.');
  }

  const result = await transcribeFn(filePath, language, (p) => { currentProcess = p; }, { model });
  currentProcess = null;
  if (!result || result.text === null || result.text === undefined) {
    throw new Error('Échec de la transcription Whisper locale.');
  }

  const engineLabel = `${config.asrEngine || 'local'}:${result.model || model}`;
  await dbPool.query(
    `INSERT INTO Transcripts(messageId, transcriptText, asrEngine, language, languageConfidence)
     VALUES ($1, $2, $3, $4, $5)`,
    [messageId, result.text, engineLabel, result.language || null, result.languageConfidence ?? null]
  );

  if (dbPool.driver === 'sqlite' && typeof dbPool.querySync === 'function') {
    try {
      recordAuditEvent(dbPool, {
        category: 'audio',
        event: 'audio_transcribed_on_demand',
        entityType: 'message',
        entityId: String(messageId).slice(0, 64),
        actor,
        metadata: {
          engine: engineLabel,
          language: result.language || null,
          charLength: String(result.text || '').length
        }
      });
    } catch (_) {
      // non-fatal
    }
  }

  return {
    cached: false,
    messageId,
    text: result.text,
    language: result.language || null,
    languageConfidence: result.languageConfidence ?? null,
    asrEngine: engineLabel
  };
}

async function getNext() {
  const { rows } = await pool.query(
    `SELECT a.messageId, a.filePath FROM Attachments a
     LEFT JOIN Transcripts t ON a.messageId = t.messageId
     WHERE t.messageId IS NULL
       AND a.status = 'saved'
       AND a.filePath IS NOT NULL
       AND a.mimeType LIKE 'audio/%'
     ORDER BY a.id ASC LIMIT 1`
  );
  return rows[0];
}

async function processOne() {
  const job = await getNext();
  if (!job) return false;
  try {
    await transcribeMessageById(job.messageid, { actor: 'audio_job' });
  } catch (err) {
    console.error('Audio job error:', err.message);
  }
  return true;
}

async function run() {
  if (running) return;
  running = true;
  while (running) {
    const processed = await processOne();
    if (!processed) break;
  }
  running = false;
}

function startProcessing() {
  if (!running) run();
}

function pauseProcessing() {
  running = false;
  if (currentProcess && currentProcess.kill) {
    currentProcess.kill();
    currentProcess = null;
  }
}

function isProcessing() {
  return running;
}

if (require.main === module) {
  startProcessing();
}

module.exports = {
  startProcessing,
  pauseProcessing,
  isProcessing,
  transcribeMessageById
};
