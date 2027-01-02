const config = require('./config');
const db = require('./db');
const setupDb = require('./setupDb');
const initWhatsApp = require('./waClient');
const startDashboard = require('./dashboard');
const { acquireLock } = require('./lock');

let dashboardServer = null;

async function startListener() {
  if (!config.collectionMode || config.generateReplies) {
    throw new Error('Listener requires ENEL_COLLECTION_MODE=true (no auto-replies, no sending).');
  }

  acquireLock();
  console.log('ENEL listen-only mode starting:', {
    collectionMode: config.collectionMode,
    generateReplies: config.generateReplies,
    dbDriver: config.dbDriver
  });

  await db.waitForDb();
  await setupDb();

  // Start read-only local API (127.0.0.1:3001) for status & message consultation
  dashboardServer = startDashboard(null);

  await initWhatsApp();
  console.log('ENEL WhatsApp listener active (receive-only, auto-replies disabled)');
}

if (require.main === module) {
  startListener().catch((err) => {
    console.error('ENEL listener failed:', err.message);
    if (dashboardServer) dashboardServer.close(() => process.exit(1));
    else process.exit(1);
  });
}

module.exports = { startListener };
