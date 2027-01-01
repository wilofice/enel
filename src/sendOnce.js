const path = require('path');
const readline = require('readline/promises');

function validateRecipient(value) {
  if (!/^\+[1-9]\d{7,14}$/.test(value)) throw new Error('Numéro international invalide');
  return value.slice(1);
}

async function sendOnce(client, number, message) {
  const digits = validateRecipient(number);
  if (typeof message !== 'string' || !message.trim()) throw new Error('Message vide');
  const recipient = await client.getNumberId(digits);
  if (!recipient || !recipient._serialized) throw new Error('Numéro WhatsApp introuvable');
  return client.sendMessage(recipient._serialized, message);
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
  const automatic = process.argv[2] === '--auto';
  const target = automatic ? process.argv[3] : null;
  if (automatic) validateRecipient(target);
  const messages = ['Bonne année ! Ceci est un message de test ENEL.', 'Meilleurs vœux ! Petit message de test ENEL.', 'Très belle année ! Ceci est un test de messagerie.'];
  const message = messages[Math.floor(Math.random() * messages.length)];
  acquireLock();
  const client = new Client({
    ...clientOptions(),
    authStrategy: createPreservingAuth(LocalAuth, { dataPath: path.resolve(__dirname, '..', '.wwebjs_auth') })
  });
  const input = automatic ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
  const autoSend = automatic ? createAutoSender(client, target, message) : null;
  let started = false;
  client.on('qr', qr => { qrcode.generate(qr, { small: true }); console.log('Scanne ce QR avec WhatsApp Business.'); });
  client.on('authenticated', () => console.log('Compte authentifié.'));
  client.on('auth_failure', () => { console.error('Échec de l’authentification.'); process.exitCode = 1; if (input) input.close(); });
  client.on('ready', async () => {
    if (started) return;
    started = true;
    try {
      console.log('Connecté. Aucun historique ni message entrant n’est collecté.');
      if (automatic) {
        console.log('Envoi du message de test demandé.');
        await autoSend();
        console.log('Message remis à WhatsApp. Vérifie sa réception.');
        return;
      }
      const number = await input.question('Numéro international (+...) : ');
      const message = await input.question('Message exact : ');
      validateRecipient(number);
      if (!message.trim()) throw new Error('Message vide');
      const confirm = await input.question('Envoyer ce message à ce numéro ? Tape ENVOYER : ');
      if (confirm !== 'ENVOYER') { console.log('Envoi annulé.'); return; }
      await sendOnce(client, number, message);
      console.log('Message remis à WhatsApp pour envoi.');
    } catch (err) {
      console.error('Échec du test :', err.message);
      process.exitCode = 1;
    } finally {
      if (input) input.close();
      await client.destroy().catch(() => {});
    }
  });
  try { await client.initialize(); }
  catch (_) { console.error('Impossible de démarrer WhatsApp.'); process.exitCode = 1; if (input) input.close(); await client.destroy().catch(() => {}); }
}

if (require.main === module) main().catch(() => { console.error('Démarrage impossible : vérifie le numéro.'); process.exitCode = 1; });
module.exports = { validateRecipient, sendOnce, createAutoSender };
