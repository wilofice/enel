const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { createSqlitePool } = require('../src/db');
const setupDb = require('../src/setupDb');
const {
  upsertCanonicalContact,
  resolveCanonicalContactId,
  importNewYearCampaignFiles,
  getCampaignSummary,
  listBatchRecipients,
  recordRecipientDecision,
  getResumeCursor,
  setCampaignSendAuthorization,
  setBatchSendAuthorization,
  prepareSendAttempt,
  markAttemptInProgress,
  markAttemptAcknowledged,
  markAttemptUncertain,
  recoverInterruptedAttempts,
  resolveUncertainAttempt,
  linkIncomingReplyToCampaign
} = require('../src/campaignStore');
const { backupDatabase, verifyBackup, restoreDatabase } = require('../src/storageBackup');
const { recordAuditEvent, listAuditEvents } = require('../src/auditLog');
const { createApi } = require('../src/api');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'enel-storage-test-'));
}

function createSampleJsonFixture(dir) {
  const recipients = [];
  for (let i = 1; i <= 15; i++) {
    const isNamed = i <= 12;
    const day = String(31 - i).padStart(2, '0');
    recipients.push({
      id: `${900000000000 + i}@lid`,
      name: isNamed ? `Contact ${String(i).padStart(2, '0')}` : null,
      phone: `+336100000${String(i).padStart(2, '0')}`,
      lastOutgoingAt: `2026-12-${day}T10:00:00.000Z`
    });
  }

  const discoveryPath = path.join(dir, 'recipients-2026-sample.json');
  const reviewPath = path.join(dir, 'recipient-review.json');
  const draftPath = path.join(dir, 'new-year-2027-draft.json');

  fs.writeFileSync(discoveryPath, JSON.stringify({
    createdAt: '2027-01-01T10:00:00.000Z',
    year: 2026,
    timeZone: 'Europe/Paris',
    exhaustive: false,
    limitation: 'Sample non-exhaustive fixture',
    directChats: 20,
    scanned: 20,
    errors: 0,
    remaining: 0,
    recipients
  }, null, 2));

  fs.writeFileSync(reviewPath, JSON.stringify({
    source: discoveryPath,
    batchSize: 10,
    sendAuthorized: false,
    contacts: recipients.map((r, idx) => ({
      number: idx + 1,
      ...r,
      review: 'pending'
    }))
  }, null, 2));

  fs.writeFileSync(draftPath, JSON.stringify({
    status: 'draft',
    sendAuthorized: false,
    source: discoveryPath,
    sourceExhaustive: false,
    message: 'Bonne année 2027 !',
    recipients
  }, null, 2));

  return { discoveryPath, reviewPath, draftPath };
}

describe('ENEL durable SQLite storage', () => {
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('migrations are transactional, versioned, idempotent, and handle duplicate contact numbers safely', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'enel.sqlite');
    const pool = createSqlitePool(dbPath);
    try {
      // Simulate legacy Contacts table with duplicate unnormalized numbers before migrations run
      pool.execSync(`
        CREATE TABLE Contacts (
          id TEXT PRIMARY KEY,
          seq INTEGER UNIQUE,
          name TEXT,
          profile TEXT,
          contactNumber TEXT,
          lastSentAt INTEGER,
          lastMessageAt INTEGER
        );
        INSERT INTO Contacts(id, seq, name, contactNumber) VALUES ('33611111111@c.us', 1, 'Alice', '+33 6 11 11 11 11');
        INSERT INTO Contacts(id, seq, name, contactNumber) VALUES ('123456789012@lid', 2, 'Alice LID', '33611111111');
      `);

      const first = await setupDb(pool);
      expect(first.driver).toBe('sqlite');
      expect(first.appliedNow).toEqual([1, 2, 3, 4]);

      const second = await setupDb(pool);
      expect(second.appliedNow).toEqual([]);

      const rows = pool.querySync('SELECT id, contactNumber FROM Contacts ORDER BY seq ASC').rows;
      expect(rows[0].contactnumber).toBe('33611111111');
      expect(rows[1].contactnumber).toBeNull();
    } finally {
      pool.closeSync();
    }
  });

  test('canonical contacts preserve @lid aliases without inventing numbers', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const pool = createSqlitePool(path.join(dir, 'enel.sqlite'));
    try {
      await setupDb(pool);

      const withPhone = upsertCanonicalContact(pool, {
        sourceChatId: '555123456789@lid',
        name: 'Claire Martin',
        phone: '+33612345678',
        lastSentAt: 1798700000
      });
      expect(withPhone.canonicalId).toBe('33612345678@c.us');
      expect(resolveCanonicalContactId(pool, { chatId: '555123456789@lid' })).toBe('33612345678@c.us');
      expect(resolveCanonicalContactId(pool, { chatId: '33612345678@c.us' })).toBe('33612345678@c.us');

      // LID without phone MUST NOT invent a contactNumber from the LID digits
      const lidOnly = upsertCanonicalContact(pool, {
        sourceChatId: '888999777666@lid',
        name: 'No Phone Yet',
        phone: null
      });
      expect(lidOnly.canonicalId).toBe('888999777666@lid');
      expect(lidOnly.contactNumber).toBeNull();
      const row = pool.querySync('SELECT contactNumber FROM Contacts WHERE id = $1', [lidOnly.canonicalId]).rows[0];
      expect(row.contactnumber).toBeNull();
    } finally {
      pool.closeSync();
    }
  });

  test('import is idempotent, splits named/unnamed cohorts into batches of 10, and survives restart with decisions intact', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'enel.sqlite');
    const fixture = createSampleJsonFixture(dir);

    let pool = createSqlitePool(dbPath);
    let batch1;
    try {
      await setupDb(pool);
      const run1 = importNewYearCampaignFiles(pool, fixture);
      expect(run1.totalDiscovered).toBe(15);
      expect(run1.namedCount).toBe(12);
      expect(run1.unnamedCount).toBe(3);
      expect(run1.namedBatches).toBe(2);
      expect(run1.unnamedBatches).toBe(1);
      expect(run1.sendAuthorized).toBe(false);
      expect(run1.sourceExhaustive).toBe(false);
      expect(run1.replayed).toBe(false);

      // Record durable operator decisions on batch 1
      batch1 = listBatchRecipients(pool, 'new-year-2027', { cohort: 'named_first', batchNumber: 1 });
      expect(batch1).toHaveLength(10);
      recordRecipientDecision(pool, {
        campaignId: 'new-year-2027',
        recipientId: batch1[0].id,
        decision: 'approved',
        actor: 'operator'
      });
      recordRecipientDecision(pool, {
        campaignId: 'new-year-2027',
        recipientId: batch1[1].id,
        decision: 'excluded',
        reason: 'Déjà vu en personne',
        actor: 'operator'
      });

      // Replay import — must NOT duplicate contacts or overwrite review decisions
      const run2 = importNewYearCampaignFiles(pool, fixture);
      expect(run2.replayed).toBe(true);
      expect(run2.campaignRecipientsInserted).toBe(0);
      expect(run2.campaignRecipientsSkipped).toBe(15);
    } finally {
      pool.closeSync();
    }

    // Reopen from disk to prove stop/restart persistence & resume cursor
    pool = createSqlitePool(dbPath);
    try {
      const summary = getCampaignSummary(pool, 'new-year-2027');
      expect(summary.sendAuthorized).toBe(false);
      expect(summary.totals.total).toBe(15);
      expect(summary.totals.named_first).toBe(12);
      expect(summary.totals.unnamed_deferred).toBe(3);
      expect(summary.totals.byReviewStatus.approved).toBe(1);
      expect(summary.totals.byReviewStatus.excluded).toBe(1);
      expect(summary.totals.byReviewStatus.pending).toBe(13);

      const cursor = getResumeCursor(pool, 'new-year-2027', { cohort: 'named_first' });
      expect(cursor.nextForReview.queueOrder).toBe(3);
      expect(cursor.nextForReview.recipientId).toBe(batch1[2].id);
      expect(cursor.nextForSend.queueOrder).toBe(1);
      expect(cursor.nextForSend.batchSendAuthorized).toBe(false);
    } finally {
      pool.closeSync();
    }
  });

  test('send attempts enforce authorization, crash recovery locks in-flight as uncertain, and prevents automatic resend', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'enel.sqlite');
    const fixture = createSampleJsonFixture(dir);
    const pool = createSqlitePool(dbPath);

    try {
      await setupDb(pool);
      importNewYearCampaignFiles(pool, fixture);
      const batch1 = listBatchRecipients(pool, 'new-year-2027', { cohort: 'named_first', batchNumber: 1 });
      const r1 = batch1[0].id;
      const r2 = batch1[1].id;
      const r3 = batch1[2].id;

      recordRecipientDecision(pool, { campaignId: 'new-year-2027', recipientId: r1, decision: 'approved' });
      recordRecipientDecision(pool, { campaignId: 'new-year-2027', recipientId: r2, decision: 'approved' });
      recordRecipientDecision(pool, { campaignId: 'new-year-2027', recipientId: r3, decision: 'approved' });

      // Blocked when campaign & batch are not authorized
      expect(() => prepareSendAttempt(pool, { campaignId: 'new-year-2027', recipientId: r1 }))
        .toThrow(/Campaign send is not authorized/);

      setCampaignSendAuthorization(pool, 'new-year-2027', true, { actor: 'operator' });
      expect(() => prepareSendAttempt(pool, { campaignId: 'new-year-2027', recipientId: r1 }))
        .toThrow(/Batch named_first#1 send is not authorized/);

      setBatchSendAuthorization(pool, { campaignId: 'new-year-2027', cohort: 'named_first', batchNumber: 1, authorized: true });

      // r1: prepared -> in_progress -> crash!
      const a1 = prepareSendAttempt(pool, { campaignId: 'new-year-2027', recipientId: r1 });
      markAttemptInProgress(pool, a1.attemptId);

      // r2: prepared only (interrupted BEFORE dispatch)
      const a2 = prepareSendAttempt(pool, { campaignId: 'new-year-2027', recipientId: r2 });

      // r3: full acknowledged send
      const a3 = prepareSendAttempt(pool, { campaignId: 'new-year-2027', recipientId: r3 });
      markAttemptInProgress(pool, a3.attemptId);
      markAttemptAcknowledged(pool, a3.attemptId, { whatsappMessageId: 'true_33610000003@c.us_ABC123', ackCode: 1 });

      // Simulate restart recovery
      const recovery = recoverInterruptedAttempts(pool);
      expect(recovery.movedToUncertain).toBe(1);
      expect(recovery.cancelledBeforeDispatch).toBe(1);

      // r1 MUST be locked as uncertain and NEVER auto-retried
      expect(() => prepareSendAttempt(pool, { campaignId: 'new-year-2027', recipientId: r1 }))
        .toThrow(/uncertain|manual verification/i);

      // r3 (already server_acknowledged) MUST NEVER be resent
      expect(() => prepareSendAttempt(pool, { campaignId: 'new-year-2027', recipientId: r3 }))
        .toThrow(/active or completed/i);

      // r2 (prepared before crash) resumed cleanly at exact contact
      const cursor = getResumeCursor(pool, 'new-year-2027', { cohort: 'named_first' });
      expect(cursor.nextForSend.recipientId).toBe(r2);
      expect(cursor.blockedUncertainCount).toBe(1);
      expect(cursor.blockedUncertain[0].attemptId).toBe(a1.attemptId);

      // Manual resolution on r1: confirmed NOT sent -> unlocks attempt #2
      resolveUncertainAttempt(pool, a1.attemptId, {
        resolution: 'confirmed_not_sent_retry_allowed',
        actor: 'operator',
        notes: 'Checked WhatsApp Business: message absent'
      });
      const a1Retry = prepareSendAttempt(pool, { campaignId: 'new-year-2027', recipientId: r1 });
      expect(a1Retry.attemptNumber).toBe(2);

      // Mark attempt #2 uncertain explicitly and resolve as already sent -> stays permanently locked
      markAttemptInProgress(pool, a1Retry.attemptId);
      markAttemptUncertain(pool, a1Retry.attemptId, { errorCode: 'ACK_TIMEOUT' });
      resolveUncertainAttempt(pool, a1Retry.attemptId, {
        resolution: 'confirmed_sent_in_whatsapp',
        actor: 'operator'
      });
      expect(() => prepareSendAttempt(pool, { campaignId: 'new-year-2027', recipientId: r1 }))
        .toThrow(/active or completed/i);

      // Incoming reply association: distinguish explicit_quote vs post_send_window, even via @lid
      const r3Contact = batch1[2].contactid;
      const r3Lid = batch1[2].sourcechatid;
      const nowUnix = Math.floor(Date.now() / 1000);
      pool.querySync(
        'INSERT INTO Messages(id, chatId, fromMe, timestamp, body, messageType, quotedMessageId) VALUES ($1, $2, 0, $3, $4, $5, $6)',
        ['in-quote-1', r3Contact, nowUnix + 30, 'Merci beaucoup !', 'chat', 'true_33610000003@c.us_ABC123']
      );
      pool.querySync(
        'INSERT INTO Messages(id, chatId, fromMe, timestamp, body, messageType) VALUES ($1, $2, 0, $3, $4, $5)',
        ['in-plain-2', r3Contact, nowUnix + 120, 'À très vite', 'chat']
      );

      const linkQuoted = linkIncomingReplyToCampaign(pool, {
        incomingMessageId: 'in-quote-1',
        chatId: r3Lid,
        quotedMessageId: 'true_33610000003@c.us_ABC123',
        timestamp: nowUnix + 30
      });
      expect(linkQuoted.linkType).toBe('explicit_quote');

      const linkWindow = linkIncomingReplyToCampaign(pool, {
        incomingMessageId: 'in-plain-2',
        chatId: r3Lid,
        quotedMessageId: null,
        timestamp: nowUnix + 120
      });
      expect(linkWindow.linkType).toBe('post_send_window');
    } finally {
      pool.closeSync();
    }
  });

  test('verified online backup and restore roundtrip detects corruption and restores data intact', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const livePath = path.join(dir, 'live.sqlite');
    const backupDir = path.join(dir, 'backups');
    const restoredPath = path.join(dir, 'restored.sqlite');
    const fixture = createSampleJsonFixture(dir);

    const pool = createSqlitePool(livePath);
    let backupRes;
    try {
      await setupDb(pool);
      importNewYearCampaignFiles(pool, fixture);
      const batch1 = listBatchRecipients(pool, 'new-year-2027', { cohort: 'named_first', batchNumber: 1 });
      recordRecipientDecision(pool, {
        campaignId: 'new-year-2027',
        recipientId: batch1[0].id,
        decision: 'approved',
        actor: 'operator'
      });

      backupRes = await backupDatabase(pool, backupDir, { label: 'test-enel' });
      expect(backupRes.manifest.integrity).toBe('ok');
      expect(backupRes.manifest.tableCounts.Contacts).toBe(15);
      expect(backupRes.manifest.tableCounts.CampaignRecipients).toBe(15);

      const verified = verifyBackup(backupRes.backupPath, backupRes.manifestPath);
      expect(verified.manifestChecked).toBe(true);
      expect(verified.integrityOk).toBe(true);
    } finally {
      pool.closeSync();
    }

    // Restore to fresh path
    const restored = restoreDatabase(backupRes.backupPath, restoredPath, { manifestPath: backupRes.manifestPath });
    expect(restored.integrityOk).toBe(true);
    expect(restored.tableCounts.CampaignRecipients).toBe(15);

    const restoredPool = createSqlitePool(restoredPath);
    try {
      const summary = getCampaignSummary(restoredPool, 'new-year-2027');
      expect(summary.totals.byReviewStatus.approved).toBe(1);
    } finally {
      restoredPool.closeSync();
    }

    // Tamper with backup file -> verifyBackup must reject
    fs.appendFileSync(backupRes.backupPath, Buffer.from('corrupt'));
    expect(() => verifyBackup(backupRes.backupPath, backupRes.manifestPath)).toThrow(/SHA-256 mismatch|integrity_check/i);
  });

  test('audit log redacts secrets, phone numbers, JIDs, names, and message text', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const pool = createSqlitePool(path.join(dir, 'audit.sqlite'));
    try {
      await setupDb(pool);
      recordAuditEvent(pool, {
        category: 'test',
        event: 'redaction_check',
        entityType: 'contact',
        entityId: '33612345678@c.us',
        metadata: {
          phone: '+33612345678',
          contactName: 'Secret Name',
          body: 'Private conversation text',
          qr: '2@SECRET_QR',
          token: 'gho_secret',
          embeddedPhone: 'Call +33699887766 now',
          batchNumber: 1,
          count: 10
        }
      });

      const events = listAuditEvents(pool, { category: 'test' });
      expect(events).toHaveLength(1);
      const serialized = JSON.stringify(events[0]);
      expect(serialized).not.toContain('33612345678');
      expect(serialized).not.toContain('33699887766');
      expect(serialized).not.toContain('Secret Name');
      expect(serialized).not.toContain('Private conversation');
      expect(serialized).not.toContain('SECRET_QR');
      expect(serialized).not.toContain('gho_secret');
      expect(events[0].metadata.batchNumber).toBe(1);
      expect(events[0].metadata.count).toBe(10);
    } finally {
      pool.closeSync();
    }
  });

  test('read-only REST API works directly on real SQLite database', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const pool = createSqlitePool(path.join(dir, 'api.sqlite'));
    let server = null;
    try {
      await setupDb(pool);
      upsertCanonicalContact(pool, {
        sourceChatId: '999000111222@lid',
        name: 'Nadia Dupont',
        phone: '+33622223333',
        lastSentAt: 1798700000
      });
      await pool.query(
        'INSERT INTO Messages(id, chatId, fromMe, timestamp, body, senderId, messageType) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        ['msg-100', '33622223333@c.us', false, 1798700100, 'Bonjour Enel', '33622223333@c.us', 'chat']
      );
      await pool.query(
        'INSERT INTO Messages(id, chatId, fromMe, timestamp, body, senderId, messageType) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        ['msg-101', '33622223333@c.us', true, 1798700200, 'Bonne année', 'self@c.us', 'chat']
      );

      const app = express();
      app.use('/api/v1', createApi({
        pool,
        connectionStatus: { get: () => ({ state: 'STOPPED' }) },
        mediaRoot: dir
      }));
      server = app.listen(0, '127.0.0.1');
      await new Promise(resolve => server.once('listening', resolve));
      const root = `http://127.0.0.1:${server.address().port}/api/v1`;

      const status = await (await fetch(`${root}/status`)).json();
      expect(status.database).toBe('READY');
      expect(status.lastMessageAt).toBeTruthy();

      const contacts = await (await fetch(`${root}/contacts?q=nadia`)).json();
      expect(contacts.items).toHaveLength(1);
      expect(contacts.items[0].id).toBe('33622223333@c.us');

      const messages = await (await fetch(`${root}/messages?q=bonjour`)).json();
      expect(messages.items).toHaveLength(1);
      expect(messages.items[0].id).toBe('msg-100');

      const stats = await (await fetch(`${root}/statistics`)).json();
      expect(Number(stats.total)).toBe(2);
      expect(Number(stats.outgoing)).toBe(1);
      expect(Number(stats.incoming)).toBe(1);
      expect(Number(stats.conversations)).toBe(1);
    } finally {
      if (server) server.close();
      pool.closeSync();
    }
  });
});
