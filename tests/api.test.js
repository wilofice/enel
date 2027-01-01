const express = require('express');

test('status is read only and reports connection state', async () => {
  const { createApi } = require('../src/api');
  const app = express();
  app.use('/api/v1', createApi({
    pool: { query: async () => ({ rows: [{ count: '2' }] }) },
    connectionStatus: { get: () => ({ state: 'READY', changedAt: '2027-01-01T00:00:00.000Z' }) }
  }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const root = `http://127.0.0.1:${server.address().port}/api/v1`;
    const status = await fetch(`${root}/status`);
    expect(status.status).toBe(200);
    expect((await status.json()).connection.state).toBe('READY');
    const write = await fetch(`${root}/messages`, { method: 'POST' });
    expect(write.status).toBe(405);
    const bad = await fetch(`${root}/messages?limit=99999`);
    expect(bad.status).toBe(400);
  } finally {
    server.close();
  }
});

test('Paris day bounds use local midnight across daylight saving time', () => {
  const { parisDayBounds } = require('../src/api');
  const bounds = parisDayBounds('2026-03-29');
  expect(bounds.to - bounds.from).toBe(23 * 60 * 60);
});
