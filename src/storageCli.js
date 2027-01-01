const path = require('path');
const fs = require('fs');
const { pool } = require('./db');
const setupDb = require('./setupDb');
const {
  importNewYearCampaignFiles,
  getCampaignSummary,
  getResumeCursor,
  recoverInterruptedAttempts
} = require('./campaignStore');
const { backupDatabase, verifyBackup } = require('./storageBackup');
const { listAuditEvents } = require('./auditLog');

function findDefaultDiscoveryFiles(baseDir = path.resolve(__dirname, '..', 'data', 'recipient-discovery')) {
  const files = fs.readdirSync(baseDir).sort();
  const discovery = files.filter(f => /^recipients-2026-\d+\.json$/.test(f)).pop();
  if (!discovery) throw new Error('No recipients-2026-*.json file found in data/recipient-discovery');
  return {
    discoveryPath: path.join(baseDir, discovery),
    reviewPath: path.join(baseDir, 'recipient-review.json'),
    draftPath: path.join(baseDir, 'new-year-2027-draft.json')
  };
}

async function main() {
  const command = process.argv[2] || 'status';

  if (command === 'setup') {
    const res = await setupDb(pool);
    console.log(JSON.stringify({ driver: pool.driver, ...res }, null, 2));
    return;
  }

  await setupDb(pool);

  if (command === 'import-new-year') {
    const paths = findDefaultDiscoveryFiles();
    const summary = importNewYearCampaignFiles(pool, paths);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (command === 'status') {
    const summary = getCampaignSummary(pool, 'new-year-2027');
    const cursorNamed = summary ? getResumeCursor(pool, 'new-year-2027', { cohort: 'named_first' }) : null;
    const cursorUnnamed = summary ? getResumeCursor(pool, 'new-year-2027', { cohort: 'unnamed_deferred' }) : null;
    const imports = pool.querySync(
      'SELECT id, sourceKind, sourcePath, exhaustive, totalRecords, importedAt FROM ImportRuns ORDER BY id ASC'
    ).rows;
    const contacts = pool.querySync('SELECT COUNT(*) AS cnt FROM Contacts').rows[0].cnt;
    const aliases = pool.querySync('SELECT COUNT(*) AS cnt FROM ContactAliases').rows[0].cnt;
    console.log(JSON.stringify({
      driver: pool.driver,
      contacts: Number(contacts),
      aliases: Number(aliases),
      imports,
      campaign: summary,
      resumeNamedFirst: cursorNamed,
      resumeUnnamedDeferred: cursorUnnamed
    }, null, 2));
    return;
  }

  if (command === 'recover') {
    const res = recoverInterruptedAttempts(pool, { actor: 'cli' });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'backup') {
    const backupDir = process.argv[3] || path.resolve(process.env.USERPROFILE || '.', 'enel-session-archives', 'db-backups');
    const res = await backupDatabase(pool, backupDir, { label: 'enel-db', actor: 'cli' });
    console.log(JSON.stringify({
      backupPath: res.backupPath,
      manifestPath: res.manifestPath,
      bytes: res.manifest.bytes,
      sha256: res.manifest.sha256,
      integrity: res.manifest.integrity,
      tableCounts: res.manifest.tableCounts
    }, null, 2));
    return;
  }

  if (command === 'verify-backup') {
    const target = process.argv[3];
    if (!target) throw new Error('Usage: node src/storageCli.js verify-backup <backup.sqlite>');
    const res = verifyBackup(target);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'audit') {
    const limit = Number(process.argv[3]) || 25;
    console.log(JSON.stringify(listAuditEvents(pool, { limit }), null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

if (require.main === module) {
  main()
    .then(() => pool.end())
    .catch(async (err) => {
      console.error('Storage CLI failed:', err.message);
      await pool.end().catch(() => {});
      process.exit(1);
    });
}

module.exports = { findDefaultDiscoveryFiles };
