const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const QRCode = require('qrcode');
const { sendOnce } = require('./sendOnce');

function safeInitError(err) {
  const allowed = new Set(['Error', 'TimeoutError', 'ProtocolError', 'TargetCloseError']);
  const name = allowed.has(err?.name) ? err.name : 'Error';
  const match = /^Waiting failed: (\d{1,7})ms exceeded$/.exec(String(err?.message || ''));
  return { name, message: match ? `Waiting failed: ${match[1]}ms exceeded` : 'Détails sensibles masqués' };
}

function clientOptions() {
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  return {
    authTimeoutMs: 60000,
    puppeteer: { headless: true, timeout: 60000, executablePath: process.env.ENEL_CHROME_PATH || (fs.existsSync(edge) ? edge : undefined), args: ['--no-sandbox'] }
  };
}

function createPreservingAuth(LocalAuth, options) {
  class PreservingAuth extends LocalAuth {
    async logout() {
      console.warn('Session WhatsApp déconnectée ; profil conservé.');
    }
  }
  return new PreservingAuth(options);
}

function createApp({ client, token, getStatus }) {
  const app = express();
  let sending = false;
  let attempted = false;
  app.use((req, res, next) => {
    const host = (req.headers.host || '').split(':')[0];
    if (!['127.0.0.1', 'localhost'].includes(host)) return res.sendStatus(403);
    res.set('Cache-Control', 'no-store');
    res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'");
    next();
  });
  app.use(express.json({ limit: '8kb' }));
  app.use('/api', (req, res, next) => {
    if (req.get('X-ENEL-Token') !== token) return res.status(401).json({ error: 'Accès refusé' });
    next();
  });
  app.get('/api/status', async (req, res) => {
    const state = getStatus();
    res.json({ state: state.state, qr: state.qr ? await QRCode.toDataURL(state.qr) : null, attempted });
  });
  app.post('/api/send', async (req, res) => {
    if (getStatus().state !== 'READY') return res.status(409).json({ error: 'WhatsApp n’est pas connecté.' });
    if (sending || attempted) return res.status(409).json({ error: 'Un envoi a déjà été tenté.' });
    const { number, message } = req.body || {};
    if (typeof number !== 'string' || !/^\+[1-9]\d{7,14}$/.test(number) || typeof message !== 'string' || !message.trim() || message.length > 4000) return res.status(400).json({ error: 'Vérifie le numéro et le message.' });
    sending = true;
    attempted = true;
    try { await sendOnce(client, number, message); res.json({ ok: true }); }
    catch (_) { res.status(500).json({ error: 'Échec ou résultat incertain. Vérifie WhatsApp avant tout nouvel essai.' }); }
    finally { sending = false; }
  });
  app.use(express.static(path.join(__dirname, '../public/send-test'), { index: 'index.html' }));
  return app;
}

async function main() {
  const { Client, LocalAuth } = require('whatsapp-web.js');
  const { acquireLock } = require('./lock');
  acquireLock();
  const client = new Client({ ...clientOptions(), authStrategy: createPreservingAuth(LocalAuth, { dataPath: path.resolve(__dirname, '..', '.wwebjs_auth') }) });
  const token = crypto.randomBytes(24).toString('hex');
  const status = { state: 'STARTING', qr: null };
  client.on('qr', qr => { status.state = 'WAITING_QR'; status.qr = qr; });
  client.on('authenticated', () => { status.state = 'AUTHENTICATED'; status.qr = null; });
  client.on('ready', () => { status.state = 'READY'; status.qr = null; });
  client.on('auth_failure', () => { status.state = 'ERROR'; status.qr = null; });
  client.on('disconnected', () => { status.state = 'DISCONNECTED'; status.qr = null; });
  client.on('error', () => { status.state = 'ERROR'; status.qr = null; });
  const server = createApp({ client, token, getStatus: () => status }).listen(0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${server.address().port}/#${token}`;
    if (process.stdin.isTTY && process.stdout.isTTY) {
      console.log('Ouvre cette adresse privée dans ton navigateur si celui-ci ne s’ouvre pas :');
      console.log(url);
      console.log('Ne partage pas cette adresse. Pour arrêter : Ctrl+C.');
      const { spawn } = require('child_process');
      const opener = spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' });
      opener.on('error', () => console.error('Ouverture automatique impossible : utilise l’adresse affichée.'));
      opener.unref();
    } else {
      console.log('Interface démarrée sans terminal interactif. Relance npm run send-test:ui depuis le bureau Windows.');
    }
  });
  client.initialize().catch(err => {
    status.state = 'ERROR';
    const safe = safeInitError(err);
    console.error(`Démarrage WhatsApp impossible : ${safe.name} : ${safe.message}`);
  });
}

if (require.main === module) main().catch(() => { console.error('Démarrage impossible.'); process.exitCode = 1; });
module.exports = { createApp, safeInitError, clientOptions, createPreservingAuth };
