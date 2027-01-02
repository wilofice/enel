const { Client, LocalAuth } = require('whatsapp-web.js');
const path = require('path');
const fs = require('fs');
const qrcode = require('qrcode-terminal');
const config = require('./config');
const { logMessageDetails } = require('./messageLogger');
const PluginManager = require('./pluginManager');
const connectionStatus = require('./connectionStatus');
const { createPreservingAuth } = require('./sendUi');

// logMessageDetails is provided by messageLogger.js

const messageQueue = [];
let processingQueue = false;
let generateDraftMessages = !config.collectionMode && config.generateReplies;
let pluginManager = null;
function enqueueMessage(client, msg, attempts = 0) {
  messageQueue.push({ client, msg, attempts });
  if (pluginManager) pluginManager.emit('incoming', msg);
  processQueue();
}

function isRealContactMessage(msg) {
  if (!msg || !msg.from) return false;
  if (msg.isStatus) return false;
  if (msg.from.endsWith('@broadcast')) return false;
  if (/@\w*newsletter\b/.test(msg.from)) return false;
  if (config.ignoreShortMessages && msg.body && msg.body.trim().length < 2) return false;
  return true;
}

async function processQueue() {
  if (processingQueue) return;
  processingQueue = true;
  while (messageQueue.length > 0) {
    const { client, msg, attempts } = messageQueue.shift();
    try {
      await handleIncoming(client, msg);
    } catch (err) {
      console.error('Failed to persist WhatsApp message');
      if (attempts < 2) {
        setTimeout(() => enqueueMessage(client, msg, attempts + 1), 5000 * (attempts + 1));
      }
    }
  }
  processingQueue = false;
}

async function handleIncoming(client, msg) {
  await logMessageDetails(msg);

  if (msg.fromMe || !generateDraftMessages) return;

  const { getHistory } = require('./history');
  const { draftReply } = require('./llm');
  const confirmDraft = require('./confirm');
  const { sendMessage, logAiReply } = require('./send');
  const { getContactName } = require('./contacts');

  const historyRecords = await getHistory(msg.from, config.historyLimit);
  if (historyRecords.length === 0) return;

  const latest = historyRecords[historyRecords.length - 1];
  const history = historyRecords.slice(0, -1);
  const newText = latest.text || '';

  const contactName = (await getContactName(msg.from)) || msg.notifyName || 'Contact';

  const draft = await draftReply(
    config.persona,
    history,
    newText,
    latest.timestamp,
    contactName
  );
  if (!draft) return;
  const originalId = msg.id._serialized || msg.id;
  await logAiReply(originalId, draft, 'draft', null);
  const finalText = await confirmDraft(draft);
  if (finalText) {
    const sent = await sendMessage(client, msg.from, finalText, msg.id._serialized || msg.id);
    if (pluginManager) pluginManager.emit('afterSend', sent);
  }
}

async function reconcileRecent(client) {
  try {
    const chats = await client.getChats();
    for (const chat of chats) {
      const id = chat.id?._serialized || chat.id || '';
      if (id === 'status@broadcast' || id.endsWith('@newsletter')) continue;
      try {
        const messages = await chat.fetchMessages({ limit: 20 });
        for (const msg of messages) {
          if (isRealContactMessage(msg)) enqueueMessage(client, msg);
        }
      } catch (_) {
        console.warn('Recent chat reconciliation failed');
      }
    }
  } catch (_) {
    console.warn('Recent message reconciliation unavailable');
  }
}

const webVersion = config.whatsAppWebVersion || '2.3000.1017054665';
const webVersionRemotePath =
  config.webVersionRemotePath ||
  'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/{version}.html';
const strictWebCache =
  typeof config.webVersionCacheStrict === 'boolean' ? config.webVersionCacheStrict : false;

const authDir = path.resolve(__dirname, '..', '.wwebjs_auth');
function browserExecutable() {
  if (process.env.ENEL_CHROME_PATH) return process.env.ENEL_CHROME_PATH;
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  return process.platform === 'win32' && fs.existsSync(edge) ? edge : undefined;
}
let activeClient = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let startPromise = null;

function initWhatsApp() {
  if (startPromise) return startPromise;
  startPromise = new Promise((resolve, reject) => {
    let readyOnce = false;
    function scheduleReconnect() {
      if (reconnectTimer || reconnectAttempts >= 5) {
        if (reconnectAttempts >= 5) {
          connectionStatus.set('ERROR');
          if (!readyOnce) reject(new Error('WhatsApp reconnect limit reached'));
          else process.exit(1);
        }
        return;
      }
      const delay = Math.min(5000 * (2 ** reconnectAttempts), 60000);
      reconnectAttempts += 1;
      reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        const old = activeClient;
        activeClient = null;
        try { if (old) await old.destroy(); } catch (_) { /* stale browser */ }
        begin();
      }, delay);
    }

    function begin() {
      connectionStatus.set('STARTING');
      const client = createClient();
      activeClient = client;
      client.on('qr', (qr) => {
        connectionStatus.set('WAITING_QR');
        if (process.env.ENEL_QR_IN_TERMINAL === 'true') qrcode.generate(qr, { small: true });
        console.log('WhatsApp is waiting for QR authentication');
      });
      client.on('authenticated', () => {
        connectionStatus.set('AUTHENTICATED');
        console.log('WhatsApp authenticated');
      });
      client.on('ready', () => {
        connectionStatus.set('READY');
        reconnectAttempts = 0;
        console.log('WhatsApp client ready');
        if (!config.collectionMode) {
          pluginManager = new PluginManager({ client, db: null, config });
          pluginManager.loadPlugins();
        }
        if (!readyOnce) { readyOnce = true; resolve(client); }
        reconcileRecent(client).catch(() => {});
      });
      client.on('disconnected', () => {
        if (activeClient !== client) return;
        connectionStatus.set('DISCONNECTED');
        console.warn('WhatsApp disconnected');
        scheduleReconnect();
      });
      client.on('auth_failure', () => {
        connectionStatus.set('ERROR');
        console.error('WhatsApp authentication failed');
        if (!readyOnce) reject(new Error('WhatsApp authentication failed'));
      });
      client.on('error', () => {
        if (activeClient !== client) return;
        connectionStatus.set('ERROR');
        console.error('WhatsApp client error');
        scheduleReconnect();
      });
      client.on('message_create', (msg) => {
        if (!isRealContactMessage(msg)) return;
        enqueueMessage(client, msg);
      });
      console.log('Initializing WhatsApp client...');
      Promise.resolve().then(() => client.initialize()).catch(() => {
        connectionStatus.set('ERROR');
        console.error('WhatsApp initialization failed');
        scheduleReconnect();
      });
    }
    begin();
  });
  return startPromise;
}

function createClient() {
  const options = {
    authTimeoutMs: 60000,
    authStrategy: createPreservingAuth(LocalAuth, { dataPath: authDir }),
    puppeteer: {
      executablePath: browserExecutable(),
      timeout: 60000,
      args: [
        '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas', '--no-first-run', '--no-zygote', '--disable-gpu'
      ],
      headless: true
    }
  };
  if (process.env.ENEL_USE_REMOTE_WEB_CACHE === 'true') {
    options.webVersion = webVersion;
    options.webVersionCache = { type: 'remote', remotePath: webVersionRemotePath, strict: strictWebCache };
  }
  return new Client(options);
}



module.exports = initWhatsApp;
module.exports.browserExecutable = browserExecutable;
module.exports.isRealContactMessage = isRealContactMessage;
