const token = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
const headers = { 'X-ENEL-Token': token };
const statusText = document.querySelector('#status');
const qr = document.querySelector('#qr');
const button = document.querySelector('#send');
const result = document.querySelector('#result');
let attempted = false;
async function refresh() {
  try {
    const response = await fetch('/api/status', { headers });
    if (!response.ok) throw new Error('Accès refusé');
    const data = await response.json();
    const labels = { STARTING: 'Connexion en cours…', WAITING_QR: 'Scanne le QR avec ton téléphone.', AUTHENTICATED: 'Compte authentifié, préparation en cours…', READY: 'WhatsApp est connecté.', ERROR: 'Connexion impossible. Relance le test.', DISCONNECTED: 'WhatsApp est déconnecté.' };
    statusText.textContent = labels[data.state] || 'Connexion en cours…';
    qr.hidden = !data.qr;
    if (data.qr) qr.src = data.qr;
    attempted = attempted || data.attempted;
    button.disabled = data.state !== 'READY' || attempted;
  } catch (_) { statusText.textContent = 'Interface déconnectée. Relance le test.'; button.disabled = true; }
}
document.querySelector('#form').addEventListener('submit', async event => {
  event.preventDefault();
  const number = document.querySelector('#number').value.trim();
  const message = document.querySelector('#message').value;
  if (!confirm(`Envoyer ce message à ${number} ?\n\n${message}`)) return;
  button.disabled = true;
  try {
    const response = await fetch('/api/send', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ number, message }) });
    const data = await response.json();
    result.textContent = data.ok ? 'Message remis à WhatsApp. Vérifie sa réception.' : data.error;
    if (response.status !== 400) attempted = true;
  } catch (_) { attempted = true; result.textContent = 'Résultat incertain. Vérifie WhatsApp avant de réessayer.'; }
  refresh();
});
refresh(); setInterval(refresh, 2000);
