const path = require('path');
const fs = require('fs');
const readline = require('readline/promises');

const terminalEvents = new Set(['start', 'qr_available', 'authenticated', 'ready', 'send_attempted', 'send_returned', 'server_acknowledged', 'send_failed', 'auth_failure', 'init_failure', 'disconnected', 'cancelled']);
function terminalLogRecord(event) {
  return terminalEvents.has(event) ? { event } : null;
}
function logTerminalEvent(event) {
  const record = terminalLogRecord(event);
  if (!record) return;
  try {
    const dir = path.resolve(__dirname, '..', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'send-terminal.jsonl'), JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch (_) { console.error('Impossible d’écrire le journal de test.'); }
}

function validateRecipient(value) {
  if (!/^\+[1-9]\d{7,14}$/.test(value)) throw new Error('Numéro international invalide');
  return value.slice(1);
}

async function sendOnce(client, number, message) {
  const digits = validateRecipient(number);
  if (typeof message !== 'string' || !message.trim()) throw new Error('Message vide');
  const recipient = await client.getNumberId(digits);
  if (!recipient || !recipient._serialized) throw new Error('Numéro WhatsApp introuvable');
  const result = await client.sendMessage(recipient._serialized, message, { waitUntilMsgSent: true });
  if (!result) throw new Error('Aucun résultat de WhatsApp ; envoi incertain');
  return result;
}

function waitForServerAck(client, sent, timeoutMs = 20000) {
  if (sent.ack >= 1) return Promise.resolve(sent.ack);
  if (sent.ack === -1) return Promise.reject(new Error('WhatsApp signale un échec d’envoi'));
  const id = sent.id?._serialized;
  if (!id) return Promise.reject(new Error('Identifiant absent ; envoi incertain'));
  return new Promise((resolve, reject) => {
    function finish(err, ack) {
      clearTimeout(timer);
      client.removeListener('message_ack', onAck);
      if (err) reject(err); else resolve(ack);
    }
    function onAck(msg, ack) {
      if (msg.id?._serialized !== id) return;
      if (ack >= 1) finish(null, ack);
      else if (ack === -1) finish(new Error('WhatsApp signale un échec d’envoi'));
    }
    const timer = setTimeout(() => finish(new Error('Accusé serveur absent ; envoi incertain, vérifie WhatsApp avant de réessayer')), timeoutMs);
    client.on('message_ack', onAck);
    // Read only this newly sent message, covering an ACK received just before the listener.
    if (typeof sent.reload === 'function') {
      sent.reload().then(updated => { if (updated) onAck(updated, updated.ack); }).catch(() => {});
    }
  });
}

function createAutoSender(client, number, message) {
  let started = false;
  return async () => {
    if (started) return;
    started = true;
    return sendOnce(client, number, message);
  };
}

async function main() {
  const { Client, LocalAuth } = require('whatsapp-web.js');
  const { acquireLock } = require('./lock');
  const { createPreservingAuth, clientOptions } = require('./sendUi');
  const qrcode = require('qrcode-terminal');
  const promptAuto = process.argv[2] === '--auto-prompt';
  const automatic = process.argv[2] === '--auto' || promptAuto;
  let target = automatic ? process.argv[3] : null;
  if (promptAuto) {
    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      target = (await prompt.question('Numéro destinataire au format international (+...) : ')).trim();
      validateRecipient(target);
      const answer = await prompt.question('Un message de test sera envoyé après connexion. Tape ENVOYER pour continuer : ');
      if (answer !== 'ENVOYER') { console.log('Test annulé.'); return; }
    } finally { prompt.close(); }
  }
  if (automatic) validateRecipient(target);
  const messages = ['Bonne année ! Ceci est un message de test ENEL.', 'Meilleurs vœux ! Petit message de test ENEL.', 'Très belle année ! Ceci est un test de messagerie.'];
  const message = messages[Math.floor(Math.random() * messages.length)];
  acquireLock();
  logTerminalEvent('start');
  const client = new Client({
    ...clientOptions(),
    authStrategy: createPreservingAuth(LocalAuth, { dataPath: path.resolve(__dirname, '..', '.wwebjs_auth') })
  });
  const input = automatic ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
  const autoSend = automatic ? createAutoSender(client, target, message) : null;
  let started = false;
  client.on('qr', qr => { logTerminalEvent('qr_available'); qrcode.generate(qr, { small: true }); console.log('Scanne ce QR avec WhatsApp Business.'); });
  client.on('authenticated', () => { logTerminalEvent('authenticated'); console.log('Compte authentifié.'); });
  client.on('auth_failure', () => { logTerminalEvent('auth_failure'); console.error('Échec de l’authentification.'); process.exitCode = 1; if (input) input.close(); });
  client.on('disconnected', () => logTerminalEvent('disconnected'));
  client.on('ready', async () => {
    if (started) return;
    started = true;
    logTerminalEvent('ready');
    try {
      console.log('Connecté. Aucun historique ni message entrant n’est collecté.');
      if (automatic) {
        console.log('Envoi du message de test demandé.');
        logTerminalEvent('send_attempted');
        const sent = await autoSend();
        logTerminalEvent('send_returned');
        console.log('En attente de l’accusé du serveur WhatsApp…');
        await waitForServerAck(client, sent);
        logTerminalEvent('server_acknowledged');
        console.log('Le serveur WhatsApp a confirmé l’envoi. La réception par le destinataire reste à vérifier.');
        return;
      }
      const number = await input.question('Numéro international (+...) : ');
      const message = await input.question('Message exact : ');
      validateRecipient(number);
      if (!message.trim()) throw new Error('Message vide');
      const confirm = await input.question('Envoyer ce message à ce numéro ? Tape ENVOYER : ');
      if (confirm !== 'ENVOYER') { logTerminalEvent('cancelled'); console.log('Envoi annulé.'); return; }
      logTerminalEvent('send_attempted');
      const sent = await sendOnce(client, number, message);
      logTerminalEvent('send_returned');
      console.log('En attente de l’accusé du serveur WhatsApp…');
      await waitForServerAck(client, sent);
      logTerminalEvent('server_acknowledged');
      console.log('Le serveur WhatsApp a confirmé l’envoi. La réception par le destinataire reste à vérifier.');
    } catch (err) {
      logTerminalEvent('send_failed');
      console.error('Échec du test :', err.message);
      process.exitCode = 1;
    } finally {
      if (input) input.close();
      await client.destroy().catch(() => {});
    }
  });
  try { await client.initialize(); }
  catch (_) { logTerminalEvent('init_failure'); console.error('Impossible de démarrer WhatsApp.'); process.exitCode = 1; if (input) input.close(); await client.destroy().catch(() => {}); }
}

if (require.main === module) main().catch(() => { console.error('Démarrage impossible : vérifie le numéro.'); process.exitCode = 1; });
module.exports = { validateRecipient, sendOnce, createAutoSender, terminalLogRecord, waitForServerAck };
