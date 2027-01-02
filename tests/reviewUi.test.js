const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSqlitePool } = require('../src/db');
const setupDb = require('../src/setupDb');
const {
  importNewYearCampaignFiles,
  saveRecipientDraft,
  setCampaignSendAuthorization,
  setBatchSendAuthorization,
  prepareSendAttempt
} = require('../src/campaignStore');
const { createReviewApp } = require('../src/reviewUi');

function createFixture(dir) {
  const recipients = [];
  for (let i = 1; i <= 14; i++) {
    const isNamed = i <= 12;
    const day = String(30 - i).padStart(2, '0');
    recipients.push({
      id: `${700000000000 + i}@lid`,
      name: isNamed ? `Alice Test ${String(i).padStart(2, '0')}` : null,
      phone: `+336200000${String(i).padStart(2, '0')}`,
      lastOutgoingAt: `2026-12-${day}T12:00:00.000Z`
    });
  }

  const discoveryPath = path.join(dir, 'recipients-2026-ui.json');
  const reviewPath = path.join(dir, 'recipient-review.json');
  const draftPath = path.join(dir, 'new-year-2027-draft.json');

  fs.writeFileSync(discoveryPath, JSON.stringify({
    createdAt: '2027-01-01T10:00:00.000Z',
    year: 2026,
    timeZone: 'Europe/Paris',
    exhaustive: false,
    directChats: 14,
    scanned: 14,
    errors: 0,
    remaining: 0,
    recipients
  }));
  fs.writeFileSync(reviewPath, JSON.stringify({
    source: discoveryPath,
    batchSize: 10,
    sendAuthorized: false,
    contacts: recipients.map((r, idx) => ({ number: idx + 1, ...r, review: 'pending' }))
  }));
  fs.writeFileSync(draftPath, JSON.stringify({
    status: 'draft',
    sendAuthorized: false,
    source: discoveryPath,
    sourceExhaustive: false,
    message: 'Bonne année 2027 !',
    recipients
  }));
  return { discoveryPath, reviewPath, draftPath };
}

describe('ENEL standalone Review UI', () => {
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  test('serves standalone UI without WhatsApp, persists lot-by-lot review, and auto-advances to lot 2', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enel-review-ui-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'enel.sqlite');
    const backupDir = path.join(dir, 'backups');
    const pool = createSqlitePool(dbPath);
    let server = null;

    try {
      await setupDb(pool);
      importNewYearCampaignFiles(pool, createFixture(dir));

      const app = createReviewApp({ dbPool: pool, backupDir });
      server = app.listen(0, '127.0.0.1');
      await new Promise(resolve => server.once('listening', resolve));
      const root = `http://127.0.0.1:${server.address().port}`;

      // Static HTML + security headers
      const htmlRes = await fetch(`${root}/`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('cache-control')).toBe('no-store');
      expect(htmlRes.headers.get('content-security-policy')).toContain("default-src 'self'");

      // Overview confirms standalone & sendAuthorized = false
      const overview = await (await fetch(`${root}/api/overview`)).json();
      expect(overview.standalone).toBe(true);
      expect(overview.whatsappProcessActive).toBe(false);
      expect(overview.sendAuthorized).toBe(false);
      expect(overview.campaign.totals.named_first).toBe(12);
      expect(overview.campaign.totals.unnamed_deferred).toBe(2);

      // No send endpoint exists
      const noSend = await fetch(`${root}/api/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      expect(noSend.status).toBe(404);

      // Cross-origin POST is rejected
      const badOrigin = await fetch(`${root}/api/backup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: '{}'
      });
      expect(badOrigin.status).toBe(403);

      // Initial batch defaults to Lot 1 (10 items)
      const batch1 = await (await fetch(`${root}/api/batch?cohort=named_first`)).json();
      expect(batch1.batchNumber).toBe(1);
      expect(batch1.totalBatches).toBe(2);
      expect(batch1.hasNextBatch).toBe(true);
      expect(batch1.items).toHaveLength(10);

      // Review all 10 contacts of Lot 1
      for (let i = 0; i < batch1.items.length; i++) {
        const item = batch1.items[i];
        const decision = i === 1 ? 'excluded' : (i === 2 ? 'deferred' : 'approved');
        const reason = i === 1 ? 'Pro / client' : null;
        const res = await fetch(`${root}/api/recipients/${item.id}/decision`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision, reason })
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.item.reviewStatus).toBe(decision);
      }

      // Now requesting default batch automatically loads Lot 2!
      const nextDefault = await (await fetch(`${root}/api/batch?cohort=named_first`)).json();
      expect(nextDefault.batchNumber).toBe(2);
      expect(nextDefault.items).toHaveLength(2);

      // Save a custom message on Lot 2 item #1 and edit default campaign message
      const customRes = await (await fetch(`${root}/api/recipients/${nextDefault.items[0].id}/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customMessage: 'Bonne année 2027 Alice !' })
      })).json();
      expect(customRes.ok).toBe(true);
      expect(customRes.customMessage).toBe('Bonne année 2027 Alice !');

      const defRes = await (await fetch(`${root}/api/campaign/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultMessage: 'Très belle année 2027 à toi !' })
      })).json();
      expect(defRes.ok).toBe(true);

      // Search across cohort by reason
      const searchRes = await (await fetch(`${root}/api/search?cohort=named_first&q=client`)).json();
      expect(searchRes.total).toBe(1);
      expect(searchRes.items[0].reviewReason).toBe('Pro / client');

      // 1-click backup from UI
      const backupRes = await (await fetch(`${root}/api/backup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      })).json();
      expect(backupRes.ok).toBe(true);
      expect(backupRes.integrity).toBe('ok');
      expect(fs.existsSync(path.join(backupDir, backupRes.backupFile))).toBe(true);
    } finally {
      if (server) server.close();
      pool.closeSync();
    }
  });

  test('LAN mode protects private Wi-Fi clients behind QR/code pairing and blocks public IPs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enel-review-lan-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'enel.sqlite');
    const credPath = path.join(dir, 'review-access.json');
    const pool = createSqlitePool(dbPath);
    let server = null;
    let simulatedIp = '192.168.1.42';

    try {
      await setupDb(pool);
      importNewYearCampaignFiles(pool, createFixture(dir));

      const app = createReviewApp({
        dbPool: pool,
        allowLan: true,
        lanNoAuth: false,
        accessCredentialsPath: credPath,
        getClientIp: () => simulatedIp
      });
      server = app.listen(0, '127.0.0.1');
      await new Promise(resolve => server.once('listening', resolve));
      const root = `http://127.0.0.1:${server.address().port}`;

      // Unauthenticated LAN phone cannot read contacts or fetch pairing QR
      expect((await fetch(`${root}/api/overview`)).status).toBe(401);
      expect((await fetch(`${root}/api/mobile-pairing`)).status).toBe(403);

      // Public IP is always blocked (403)
      simulatedIp = '8.8.8.8';
      expect((await fetch(`${root}/api/auth/status`)).status).toBe(403);

      // Localhost PC can retrieve pairing QR and code
      simulatedIp = '127.0.0.1';
      const pairing = await (await fetch(`${root}/api/mobile-pairing`)).json();
      expect(pairing.lanEnabled).toBe(true);
      expect(pairing.accessCode).toBeTruthy();
      expect(pairing.qrDataUrl).toMatch(/^data:image\/png;base64,/);

      // LAN phone pairs via /pair?code=... -> receives HttpOnly cookie -> unlocks API
      simulatedIp = '192.168.1.42';
      const pairRes = await fetch(`${root}/pair?code=${encodeURIComponent(pairing.accessCode)}`, {
        redirect: 'manual'
      });
      expect(pairRes.status).toBe(302);
      const setCookie = pairRes.headers.get('set-cookie');
      expect(setCookie).toContain('enel_review_session=');
      expect(setCookie).toContain('HttpOnly');

      const cookiePair = setCookie.split(';')[0];
      const unlocked = await fetch(`${root}/api/overview`, { headers: { Cookie: cookiePair } });
      expect(unlocked.status).toBe(200);
      const body = await unlocked.json();
      expect(body.standalone).toBe(true);
      expect(body.sendAuthorized).toBe(false);
    } finally {
      if (server) server.close();
      pool.closeSync();
    }
  });

  test('Step 2 personalization page only shows approved contacts and enforces brief -> draft -> validation lifecycle', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enel-review-step2-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'enel.sqlite');
    const pool = createSqlitePool(dbPath);
    let server = null;

    try {
      await setupDb(pool);
      importNewYearCampaignFiles(pool, createFixture(dir));
      const app = createReviewApp({ dbPool: pool });
      server = app.listen(0, '127.0.0.1');
      await new Promise(resolve => server.once('listening', resolve));
      const root = `http://127.0.0.1:${server.address().port}`;

      // Approve 2 contacts and exclude 1 contact in Step 1
      const b1 = await (await fetch(`${root}/api/batch?cohort=named_first`)).json();
      await fetch(`${root}/api/recipients/${b1.items[0].id}/decision`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' })
      });
      await fetch(`${root}/api/recipients/${b1.items[1].id}/decision`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'excluded', reason: 'Pro' })
      });
      await fetch(`${root}/api/recipients/${b1.items[2].id}/decision`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' })
      });

      // Step 2 HTML serves cleanly
      const pageRes = await fetch(`${root}/messages.html`);
      expect(pageRes.status).toBe(200);

      // /api/personalization returns ONLY the 2 approved contacts
      const pers1 = await (await fetch(`${root}/api/personalization`)).json();
      expect(pers1.counts.totalApproved).toBe(2);
      expect(pers1.items).toHaveLength(2);
      expect(pers1.items.every(i => i.reviewStatus === 'approved')).toBe(true);

      const targetId = pers1.items[0].id;

      // Operator saves brief -> transitions to brief_ready
      const briefRes = await (await fetch(`${root}/api/recipients/${targetId}/brief`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          relationCategory: 'long_time_no_talk',
          tonePreference: 'tu_warm',
          personalizationNotes: 'Pas écrit depuis 8 mois, reprendre contact en douceur.'
        })
      })).json();
      expect(briefRes.ok).toBe(true);
      expect(briefRes.item.messageStatus).toBe('brief_ready');

      // Safety check: even if campaign/batch were authorized, sending is blocked while brief/draft not validated
      setCampaignSendAuthorization(pool, 'new-year-2027', true);
      setBatchSendAuthorization(pool, { campaignId: 'new-year-2027', cohort: 'named_first', batchNumber: 1, authorized: true });
      expect(() => prepareSendAttempt(pool, { campaignId: 'new-year-2027', recipientId: targetId }))
        .toThrow(/pending personalization validation/i);

      // Agent writes personalized draft -> draft_ready
      const drafted = saveRecipientDraft(pool, {
        campaignId: 'new-year-2027',
        recipientId: targetId,
        draftMessage: 'Salut Alice ! Ça fait un moment, je profite de cette nouvelle année 2027 pour te souhaiter le meilleur.',
        actor: 'agent'
      });
      expect(drafted.messageStatus).toBe('draft_ready');

      // Operator requests revision -> revision_requested
      const revRes = await (await fetch(`${root}/api/recipients/${targetId}/message-decision`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'request_revision', feedback: 'Plus court' })
      })).json();
      expect(revRes.item.messageStatus).toBe('revision_requested');
      expect(revRes.item.messageFeedback).toBe('Plus court');

      // Operator validates final message -> message_approved
      const appRes = await (await fetch(`${root}/api/recipients/${targetId}/message-decision`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve', finalMessage: 'Salut Alice ! Très belle année 2027 à toi, au plaisir de se donner des nouvelles.' })
      })).json();
      expect(appRes.item.messageStatus).toBe('message_approved');
      expect(appRes.item.customMessage).toContain('Très belle année 2027');

      // Modifying brief after approval invalidates approval so stale text is never sent
      const reBrief = await (await fetch(`${root}/api/recipients/${targetId}/brief`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ personalizationNotes: 'Mentionner aussi le projet commun.' })
      })).json();
      expect(reBrief.item.messageStatus).toBe('brief_ready');

      // Excluding an approved contact directly from Step 2 ("M'a déjà écrit aujourd'hui") removes it cleanly & undo restores brief
      const exRes = await (await fetch(`${root}/api/recipients/${targetId}/decision`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'excluded', reason: "M'a déjà écrit aujourd'hui" })
      })).json();
      expect(exRes.ok).toBe(true);
      expect(exRes.item.reviewStatus).toBe('excluded');
      const persAfterEx = await (await fetch(`${root}/api/personalization`)).json();
      expect(persAfterEx.counts.totalApproved).toBe(1);

      // Undo restores contact with its personalization notes intact
      await fetch(`${root}/api/recipients/${targetId}/decision`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', reason: null })
      });
      const persRestored = await (await fetch(`${root}/api/personalization`)).json();
      expect(persRestored.counts.totalApproved).toBe(2);
      const restoredItem = persRestored.items.find(i => i.id === targetId);
      expect(restoredItem.personalizationNotes).toBe('Mentionner aussi le projet commun.');
    } finally {
      if (server) server.close();
      pool.closeSync();
    }
  });

  test('Step 4 replies & audio endpoint streams saved audio and transcribes on demand with caching', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enel-review-audio-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'enel.sqlite');
    const audioDir = path.join(dir, 'audio-files');
    fs.mkdirSync(audioDir, { recursive: true });
    const audioFile = path.join(audioDir, 'sample.ogg');
    fs.writeFileSync(audioFile, Buffer.from('OggS-fake-audio'));

    const pool = createSqlitePool(dbPath);
    let server = null;
    let transcribeCalls = 0;

    try {
      await setupDb(pool);
      importNewYearCampaignFiles(pool, createFixture(dir));
      const b1 = pool.querySync('SELECT id, contactId FROM CampaignRecipients ORDER BY queueOrder ASC LIMIT 1').rows[0];
      pool.querySync("UPDATE CampaignRecipients SET reviewStatus = 'approved', sendState = 'server_acknowledged' WHERE id = $1", [b1.id]);

      const ts = Math.floor(Date.parse('2027-01-01T23:00:00.000Z') / 1000);
      pool.querySync(
        "INSERT INTO Messages(id, chatId, fromMe, timestamp, body, messageType) VALUES ($1, $2, 0, $3, '', 'ptt')",
        ['msg-audio-1', b1.contactid, ts]
      );
      pool.querySync(
        "INSERT INTO Attachments(messageId, filePath, mimeType, byteSize, status) VALUES ($1, $2, 'audio/ogg; codecs=opus', 15, 'saved')",
        ['msg-audio-1', audioFile]
      );

      const app = createReviewApp({
        dbPool: pool,
        dataRoot: dir,
        transcribeFn: async () => {
          transcribeCalls++;
          return { text: 'Bonne année à toi aussi !', confidence: 1, language: 'fr', languageConfidence: 0.99, model: 'medium' };
        }
      });
      server = app.listen(0, '127.0.0.1');
      await new Promise(resolve => server.once('listening', resolve));
      const root = `http://127.0.0.1:${server.address().port}`;

      expect((await fetch(`${root}/replies.html`)).status).toBe(200);

      const replies1 = await (await fetch(`${root}/api/replies`)).json();
      expect(replies1.campaignReplyCount).toBe(1);
      expect(replies1.untranscribedIncomingAudio).toBe(1);
      expect(replies1.conversations[0].messages[0].audioAvailable).toBe(true);

      const streamRes = await fetch(`${root}/api/audio/msg-audio-1/file`);
      expect(streamRes.status).toBe(200);
      expect(await streamRes.text()).toBe('OggS-fake-audio');

      // On-demand transcription
      const tr1 = await (await fetch(`${root}/api/audio/msg-audio-1/transcribe`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
      })).json();
      expect(tr1.ok).toBe(true);
      expect(tr1.cached).toBe(false);
      expect(tr1.text).toBe('Bonne année à toi aussi !');
      expect(transcribeCalls).toBe(1);

      // Second call uses cached transcript from SQLite without re-running Whisper
      const tr2 = await (await fetch(`${root}/api/audio/msg-audio-1/transcribe`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
      })).json();
      expect(tr2.cached).toBe(true);
      expect(transcribeCalls).toBe(1);

      const replies2 = await (await fetch(`${root}/api/replies`)).json();
      expect(replies2.untranscribedIncomingAudio).toBe(0);
      expect(replies2.conversations[0].messages[0].transcript).toBe('Bonne année à toi aussi !');
    } finally {
      if (server) server.close();
      pool.closeSync();
    }
  });
});
