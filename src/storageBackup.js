const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync, backup } = require('node:sqlite');
const { recordAuditEvent } = require('./auditLog');

const VERIFIED_TABLES = [
  'SchemaMigrations',
  'Contacts',
  'ContactAliases',
  'ImportRuns',
  'Campaigns',
  'CampaignBatches',
  'CampaignRecipients',
  'SendAttempts',
  'CampaignReplyLinks',
  'Messages',
  'AuditEvents'
];

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function collectIntegrityAndCounts(dbFilePath) {
  const db = new DatabaseSync(dbFilePath, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get();
    const ok = integrity && integrity.integrity_check === 'ok';
    const counts = {};
    for (const table of VERIFIED_TABLES) {
      const exists = db.prepare(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?"
      ).get(table);
      if (exists) {
        counts[table] = Number(db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get().cnt);
      }
    }
    return { integrityOk: ok, integrityResult: integrity ? integrity.integrity_check : 'unknown', counts };
  } finally {
    db.close();
  }
}

async function backupDatabase(sourcePool, backupDir, { label = 'enel', actor = 'system' } = {}) {
  if (!sourcePool || sourcePool.driver !== 'sqlite') {
    throw new Error('Online SQLite backup requires an active SQLite pool');
  }
  if (!sourcePool.filePath || sourcePool.filePath === ':memory:') {
    throw new Error('Cannot back up an in-memory SQLite database to disk via file path');
  }

  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(path.resolve(backupDir), `${label}-${stamp}.sqlite`);
  const manifestPath = `${backupPath}.manifest.json`;

  await backup(sourcePool.getSqliteDb(), backupPath);

  const stats = fs.statSync(backupPath);
  const sha256 = sha256File(backupPath);
  const verification = collectIntegrityAndCounts(backupPath);
  if (!verification.integrityOk) {
    throw new Error(`SQLite backup failed integrity check: ${verification.integrityResult}`);
  }

  const manifest = {
    createdAt: new Date().toISOString(),
    backupFile: path.basename(backupPath),
    bytes: stats.size,
    sha256,
    integrity: verification.integrityResult,
    tableCounts: verification.counts
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });

  recordAuditEvent(sourcePool, {
    category: 'backup',
    event: 'sqlite_backup_verified',
    entityType: 'database',
    entityId: path.basename(backupPath),
    actor,
    metadata: {
      bytes: stats.size,
      sha256Prefix: sha256.slice(0, 16),
      integrityOk: verification.integrityOk,
      contacts: verification.counts.Contacts || 0,
      campaignRecipients: verification.counts.CampaignRecipients || 0
    }
  });

  return { backupPath, manifestPath, manifest };
}

function verifyBackup(backupPath, manifestPath = `${backupPath}.manifest.json`) {
  const absBackup = path.resolve(backupPath);
  if (!fs.existsSync(absBackup)) {
    throw new Error(`Backup file not found: ${absBackup}`);
  }

  const actualSha256 = sha256File(absBackup);
  const verification = collectIntegrityAndCounts(absBackup);
  if (!verification.integrityOk) {
    throw new Error(`Backup integrity_check failed: ${verification.integrityResult}`);
  }

  let manifestChecked = false;
  if (manifestPath && fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.sha256 && manifest.sha256 !== actualSha256) {
      throw new Error('Backup SHA-256 mismatch');
    }
    if (manifest.tableCounts) {
      for (const [table, expectedCount] of Object.entries(manifest.tableCounts)) {
        if (verification.counts[table] !== expectedCount) {
          throw new Error(`Backup table count mismatch for ${table}`);
        }
      }
    }
    manifestChecked = true;
  }

  return {
    backupPath: absBackup,
    sha256: actualSha256,
    manifestChecked,
    integrityOk: verification.integrityOk,
    tableCounts: verification.counts
  };
}

function removeWalSidecars(dbPath) {
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${dbPath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      fs.unlinkSync(sidecar);
    }
  }
}

function restoreDatabase(backupPath, targetPath, { manifestPath = `${backupPath}.manifest.json`, safetyBackupDir = null } = {}) {
  const verified = verifyBackup(backupPath, manifestPath);
  const absTarget = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(absTarget), { recursive: true });

  let preRestoreCopy = null;
  if (fs.existsSync(absTarget)) {
    const safetyDir = safetyBackupDir ? path.resolve(safetyBackupDir) : path.dirname(absTarget);
    fs.mkdirSync(safetyDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    preRestoreCopy = path.join(safetyDir, `pre-restore-${stamp}.sqlite`);
    fs.copyFileSync(absTarget, preRestoreCopy);
  }

  const tempTarget = `${absTarget}.restoring`;
  fs.copyFileSync(verified.backupPath, tempTarget);
  removeWalSidecars(absTarget);
  fs.renameSync(tempTarget, absTarget);

  const postCheck = collectIntegrityAndCounts(absTarget);
  if (!postCheck.integrityOk) {
    throw new Error(`Restored database failed integrity check: ${postCheck.integrityResult}`);
  }

  return {
    restoredPath: absTarget,
    preRestoreCopy,
    sha256: verified.sha256,
    integrityOk: postCheck.integrityOk,
    tableCounts: postCheck.counts
  };
}

module.exports = {
  backupDatabase,
  verifyBackup,
  restoreDatabase,
  collectIntegrityAndCounts
};
