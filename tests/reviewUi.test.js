const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSqlitePool } = require('../src/db');
const setupDb = require('../src/setupDb');
const { importNewYearCampaignFiles } = require('../src/campaignStore');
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
});
