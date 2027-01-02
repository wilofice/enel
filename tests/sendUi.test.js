const { createApp } = require('../src/sendUi');

test('diagnostic logs accept only known events and safe fields', () => {
  const { diagnosticRecord } = require('../src/sendUi');
  const record = diagnosticRecord('init_error', { name: 'TimeoutError', message: 'Waiting failed: 60000ms exceeded', token: 'secret', qr: 'secret' });
  expect(record).toEqual({ event: 'init_error', name: 'TimeoutError', message: 'Waiting failed: 60000ms exceeded' });
  expect(diagnosticRecord('secret-event', { message: 'secret' })).toBeNull();
});

test('preserves the auth directory when WhatsApp logs out', async () => {
  const { createPreservingAuth } = require('../src/sendUi');
  class Auth { async logout() { throw new Error('would delete the session'); } }
  const strategy = createPreservingAuth(Auth, { dataPath: 'unused' });
  await expect(strategy.logout()).resolves.toBeUndefined();
});

test('sanitizes initialization errors without exposing sensitive text', () => {
  const { safeInitError, clientOptions } = require('../src/sendUi');
  expect(safeInitError({ name: 'TimeoutError', message: 'Waiting failed: 60000ms exceeded' })).toEqual({ name: 'TimeoutError', message: 'Waiting failed: 60000ms exceeded' });
  expect(JSON.stringify(safeInitError({ name: 'QR token', message: 'cookie=secret' }))).not.toContain('secret');
  expect(clientOptions().authTimeoutMs).toBe(60000);
});

test('requires a secret and does not send twice', async () => {
  const client = { getNumberId: jest.fn().mockResolvedValue({ _serialized: 'id@c.us' }), sendMessage: jest.fn().mockResolvedValue({}) };
  const app = createApp({ client, token: 'test-secret', getStatus: () => ({ state: 'READY' }) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    expect((await fetch(url + '/api/status')).status).toBe(401);
    const options = { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ENEL-Token': 'test-secret' }, body: JSON.stringify({ number: '+33612345678', message: 'Bonjour' }) };
    expect((await fetch(url + '/api/send', options)).status).toBe(200);
    expect((await fetch(url + '/api/send', options)).status).toBe(409);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
  } finally { server.close(); }
});
