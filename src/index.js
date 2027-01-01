const fs = require('fs');
const path = require('path');
const config = require('./config');
const db = require('./db');
const setupDb = require('./setupDb');
const initWhatsApp = require('./waClient');
const { maybeFetchHistory } = require('./fetchHistory');
const startDashboard = require('./dashboard');
const { acquireLock } = require('./lock');
const { refreshContacts, shouldRefresh } = require('./updateContacts');

const AUTH_DIR = path.resolve(__dirname, '..', '.wwebjs_auth');

async function clearWhatsAppSession() {
  try {
    await fs.promises.rm(AUTH_DIR, { recursive: true, force: true });
    console.log('Removed previous WhatsApp auth session cache');
  } catch (err) {
    console.warn('Failed to remove previous auth cache', err.message);
  }
}

async function start() {
  acquireLock();
  console.log('Configuration loaded:', {
    asrEngine: config.asrEngine,
    llmEngine: config.llmEngine,
    historyLimit: config.historyLimit,
    baseFolder: config.baseFolder,
    databaseUrl: config.databaseUrl ? 'present' : 'missing'
  });
  if (config.collectionMode) startDashboard(null);
  await db.waitForDb();
  await setupDb();
  if (process.env.ENEL_RESET_WHATSAPP_SESSION === 'true') {
    await clearWhatsAppSession();
  }
  const client = await initWhatsApp();
  if (!config.skipFetchHistory) {
    await maybeFetchHistory(client);
  }
  if (!config.skipVectorJob) {
    await require('./vectorJob').run();
  }
  if (await shouldRefresh()) {
    await refreshContacts(client);
  }
  if (!config.collectionMode) startDashboard(client);
  console.log('ENEL collection service initialized');
}

start().catch(err => {
  console.error('Startup failed:', err.message);
  process.exitCode = 1;
});
