const STATES = new Set(['STARTING', 'WAITING_QR', 'AUTHENTICATED', 'READY', 'DISCONNECTED', 'ERROR']);
let state = 'STARTING';
let changedAt = new Date().toISOString();

function set(next) {
  if (!STATES.has(next)) throw new Error('Invalid WhatsApp connection state');
  state = next;
  changedAt = new Date().toISOString();
}

function get() {
  return { state, changedAt };
}

module.exports = { set, get };
