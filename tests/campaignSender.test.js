const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSqlitePool } = require('../src/db');
const setupDb = require('../src/setupDb');
const {
  importNewYearCampaignFiles,
  listBatchRecipients,
  recordRecipientDecision,
  saveRecipientDraft,
  decideRecipientMessage,
  setCampaignDefaultMedia,
  setCampaignSendAuthorization,
  setBatchSendAuthorization
} = require('../src/campaignStore');
const { runAuthorizedBulkSend, listReadyToSend } = require('../src/campaignSender');

function createFixture(dir) {
  const recipients = [1, 2, 3].map(i => ({
    id: `${600000000000 + i}@lid`,
    name: `Ami ${i}`,
    phone: `+3363000000${i}`,
    lastOutgoingAt: `2026-12-2${i}T12:00:00.000Z`
  }));
  const discoveryPath = path.join(dir, 'recipients-2026-send.json');
  const reviewPath = path.join(dir, 'recipient-review.json');
  const draftPath = path.join(dir, 'new-year-2027-draft.json');
  fs.writeFileSync(discoveryPath, JSON.stringify({
    createdAt: '2027-01-01T10:00:00.000Z', year: 2026, timeZone: 'Europe/Paris',
    exhaustive: false, directChats: 3, scanned: 3, errors: 0, remaining: 0, recipients
  }));
  fs.writeFileSync(reviewPath, JSON.stringify({
    source: discoveryPath, batchSize: 10, sendAuthorized: false,
    contacts: recipients.map((r, idx) => ({ number: idx + 1, ...r, review: 'pending' }))
  }));
  fs.writeFileSync(draftPath, JSON.stringify({
    status: 'draft', sendAuthorized: false, source: discoveryPath,
    sourceExhaustive: false, message: 'Bonne année 2027 !', recipients
  }));
  return { discoveryPath, reviewPath, draftPath };
}

describe('campaignSender safe bulk send (mocked WhatsApp)', () => {
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  test('refuses unauthorized send, sends validated text/media with ack, and locks uncertain without retry', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enel-sender-'));
    tempDirs.push(dir);
    const mediaDir = path.join(dir, 'media');
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.writeFileSync(path.join(mediaDir, 'bonne-annee-2027-chaleureux.jpg'), Buffer.from('fakejpg'));

    const pool = createSqlitePool(path.join(dir, 'enel.sqlite'));
    try {
      await setupDb(pool);
      importNewYearCampaignFiles(pool, createFixture(dir));
      const b1 = listBatchRecipients(pool, 'new-year-2027', { cohort: 'named_first', batchNumber: 1 });

      for (const r of b1) {
        recordRecipientDecision(pool, { campaignId: 'new-year-2027', recipientId: r.id, decision: 'approved' });
        saveRecipientDraft(pool, { campaignId: 'new-year-2027', recipientId: r.id, draftMessage: `Bonne année ${r.displaynamesnapshot} !` });
      }
      // Validate only #1 and #2; leave #3 as draft_ready (must NOT be sent!)
      decideRecipientMessage(pool, { campaignId: 'new-year-2027', recipientId: b1[0].id, action: 'approve' });
      decideRecipientMessage(pool, { campaignId: 'new-year-2027', recipientId: b1[1].id, action: 'approve' });
      setCampaignDefaultMedia(pool, 'new-year-2027', 'bonne-annee-2027-chaleureux.jpg', { applyToAllApproved: true });

      expect(listReadyToSend(pool, 'new-year-2027')).toHaveLength(2);

      // Refuses while sendAuthorized === 0
      await expect(runAuthorizedBulkSend({
        client: {},
        dbPool: pool,
        mediaDir,
        minDelayMs: 0,
        maxDelayMs: 0
      })).rejects.toThrow(/sendAuthorized/i);

      setCampaignSendAuthorization(pool, 'new-year-2027', true);
      setBatchSendAuthorization(pool, { campaignId: 'new-year-2027', cohort: 'named_first', batchNumber: 1, authorized: true });

      let callCount = 0;
      const sentPayloads = [];
      const mockClient = {
        async getNumberId(digits) { return { _serialized: `${digits}@c.us` }; },
        async sendMessage(jid, content, opts) {
          callCount++;
          sentPayloads.push({ jid, content, opts });
          if (callCount === 1) {
            return { id: { _serialized: 'wa-msg-1' }, ack: 1 };
          }
          // Second recipient times out without ack -> must become uncertain!
          return { id: { _serialized: 'wa-msg-2' }, ack: 0 };
        },
        on() {},
        removeListener() {}
      };

      const run1 = await runAuthorizedBulkSend({
        client: mockClient,
        dbPool: pool,
        mediaDir,
        loadMedia: (p) => ({ fakeMediaPath: p }),
        ackTimeoutMs: 25,
        minDelayMs: 0,
        maxDelayMs: 0
      });

      expect(run1.attempted).toBe(2);
      expect(run1.acknowledged).toBe(1);
      expect(run1.uncertain).toBe(1);
      expect(sentPayloads[0].content.fakeMediaPath).toContain('bonne-annee-2027-chaleureux.jpg');
      expect(sentPayloads[0].opts.caption).toContain('Bonne année');
      expect(sentPayloads[0].opts.waitUntilMsgSent).toBe(true);

      // Re-running bulk send MUST NOT retry either #1 (acknowledged) or #2 (uncertain) or #3 (unvalidated)!
      const run2 = await runAuthorizedBulkSend({
        client: mockClient,
        dbPool: pool,
        mediaDir,
        loadMedia: (p) => ({ fakeMediaPath: p }),
        ackTimeoutMs: 25,
        minDelayMs: 0,
        maxDelayMs: 0
      });
      expect(run2.attempted).toBe(0);
      expect(callCount).toBe(2);
    } finally {
      pool.closeSync();
    }
  });
});
