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
let dashboardServer = null;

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
    collectionMode: config.collectionMode,
    baseFolder: config.baseFolder,
    dbDriver: config.dbDriver,
    databaseConfigured: config.dbDriver === 'sqlite' ? true : Boolean(config.databaseUrl)
  });
  if (config.collectionMode) dashboardServer = startDashboard(null);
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
  if (!config.collectionMode) dashboardServer = startDashboard(client);
  console.log('ENEL collection service initialized');
}

start().catch(err => {
  console.error('Startup failed:', err.message);
  if (dashboardServer) dashboardServer.close(() => process.exit(1));
  else process.exit(1);
});
