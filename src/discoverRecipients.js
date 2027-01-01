const fs = require('fs');
const path = require('path');
const { sanitizeContactName } = require('./contactName');
const { parisDayBounds } = require('./api');

function bounded(operation, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Discovery timeout')), Math.max(1, ms));
    Promise.resolve(operation).then(value => { clearTimeout(timer); resolve(value); }, err => { clearTimeout(timer); reject(err); });
  });
}
function idOf(item) { return item?.id?._serialized || (typeof item?.id === 'string' ? item.id : null); }
function direct(id) { return typeof id === 'string' && /@(c\.us|lid)$/.test(id); }
function phoneOf(id) {
  const match = /^(\d{7,15})@c\.us$/.exec(id || '');
  return match ? `+${match[1]}` : null;
}

async function discoverRecipients(client, { year = 2026, budgetMs = 45000, limit = 100 } = {}) {
  const deadline = Date.now() + budgetMs;
  const from = parisDayBounds(`${year}-01-01`).from;
  const to = parisDayBounds(`${year + 1}-01-01`).from;
  const chats = await bounded(client.getChats(), budgetMs);
  const directChats = chats.filter(c => !c.isGroup && direct(idOf(c)));
  const recipients = [];
  let scanned = 0;
  let errors = 0;
  for (const chat of directChats) {
    if (Date.now() >= deadline) break;
    const id = idOf(chat);
    try {
      const recent = chat.lastMessage;
      let messages = recent?.fromMe && recent.timestamp >= from && recent.timestamp < to ? [recent] :
        await bounded(chat.fetchMessages({ limit, fromMe: true }), Math.min(5000, deadline - Date.now()));
      const outgoing = messages.filter(m => m.fromMe === true && m.timestamp >= from && m.timestamp < to);
      if (outgoing.length) {
        recipients.push({ id, name: sanitizeContactName(chat.name, id), phone: phoneOf(id),
          lastOutgoingAt: new Date(Math.max(...outgoing.map(m => m.timestamp)) * 1000).toISOString() });
      }
    } catch (_) { errors++; }
    scanned++;
  }
  // Resolve only actual WhatsApp mappings. A LID is never a phone number.
  if (typeof client.getContactLidAndPhone === 'function') {
    const unresolved = recipients.filter(r => !r.phone);
    for (let i = 0; i < unresolved.length && Date.now() < deadline; i += 25) {
      const batch = unresolved.slice(i, i + 25);
      try {
        const mappings = await bounded(client.getContactLidAndPhone(batch.map(r => r.id)), Math.min(5000, deadline - Date.now()));
        for (const record of batch) {
          const mapping = mappings.find(m => m.lid === record.id);
          record.phone = phoneOf(mapping?.pn);
        }
      } catch (_) { errors++; }
    }
  }
  const unique = new Map();
  for (const recipient of recipients) {
    const key = recipient.phone || recipient.id;
    const previous = unique.get(key);
    if (!previous || previous.lastOutgoingAt < recipient.lastOutgoingAt) unique.set(key, recipient);
  }
  return { createdAt: new Date().toISOString(), year, timeZone: 'Europe/Paris', exhaustive: false,
    limitation: 'Only synchronized history was checked; at most 100 outgoing messages per chat, with a time budget. No absence of contact can be inferred.',
    directChats: directChats.length, scanned, errors, remaining: directChats.length - scanned,
    recipients: [...unique.values()] };
}

async function main() {
  const { Client, LocalAuth } = require('whatsapp-web.js');
  const { clientOptions, createPreservingAuth } = require('./sendUi');
  const { acquireLock } = require('./lock');
  acquireLock();
  const client = new Client({ ...clientOptions(), authStrategy: createPreservingAuth(LocalAuth, { dataPath: path.resolve(__dirname, '..', '.wwebjs_auth') }) });
  try {
    const ready = new Promise((resolve, reject) => {
      client.once('ready', resolve);
      client.once('auth_failure', () => reject(new Error('Authentication required')));
      client.once('qr', () => reject(new Error('Authentication required; use the local terminal')));
      client.initialize().catch(reject);
    });
    await bounded(ready, 90000);
    const report = await discoverRecipients(client);
    const dir = path.resolve(__dirname, '..', 'data', 'recipient-discovery');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `recipients-2026-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2), { encoding: 'utf8', mode: 0o600 });
    console.log(JSON.stringify({ file, recipients: report.recipients.length, resolvedPhones: report.recipients.filter(r => r.phone).length,
      directChats: report.directChats, scanned: report.scanned, remaining: report.remaining, errors: report.errors, exhaustive: false }));
  } finally { await client.destroy().catch(() => {}); }
}
if (require.main === module) main().catch(() => { console.error('Recipient discovery failed; no messages sent.'); process.exitCode = 1; });
module.exports = { discoverRecipients };
