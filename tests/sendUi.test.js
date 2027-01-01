const { createApp } = require('../src/sendUi');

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
