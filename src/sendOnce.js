const path = require('path');
const fs = require('fs');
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

async function main() {
  const { Client, LocalAuth } = require('whatsapp-web.js');
  const qrcode = require('qrcode-terminal');
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const client = new Client({
    authStrategy: new LocalAuth({ dataPath: path.resolve(__dirname, '..', '.wwebjs_auth') }),
    puppeteer: { headless: true, executablePath: process.env.ENEL_CHROME_PATH || (fs.existsSync(edge) ? edge : undefined), args: ['--no-sandbox'] }
  });
  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  client.on('qr', qr => { qrcode.generate(qr, { small: true }); console.log('Scanne ce QR avec WhatsApp Business.'); });
  client.on('authenticated', () => console.log('Compte authentifié.'));
  client.on('auth_failure', () => { console.error('Échec de l’authentification.'); process.exitCode = 1; input.close(); });
  client.on('ready', async () => {
    try {
      console.log('Connecté. Aucun historique ni message entrant n’est collecté.');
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
      input.close();
      await client.destroy().catch(() => {});
    }
  });
  try { await client.initialize(); }
  catch (_) { console.error('Impossible de démarrer WhatsApp.'); process.exitCode = 1; input.close(); await client.destroy().catch(() => {}); }
}

if (require.main === module) main();
module.exports = { validateRecipient, sendOnce };
