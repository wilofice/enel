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

test('message search uses parameters and hides database errors', async () => {
  const { createApi } = require('../src/api');
  const queries = [];
  const pool = { query: async (sql, values) => {
    queries.push({ sql, values });
    if (values?.[0] === '%fail%') throw new Error('private database detail');
    return { rows: [] };
  } };
  const app = express();
  app.use('/api/v1', createApi({ pool, connectionStatus: { get: () => ({ state: 'READY' }) } }));
  const server = app.listen(0, '127.0.0.1');
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const root = `http://127.0.0.1:${server.address().port}/api/v1`;
    const search = await fetch(`${root}/messages?q=${encodeURIComponent("x' OR 1=1 --")}`);
    expect(search.status).toBe(200);
    expect(queries[0].sql).not.toContain('OR 1=1');
    expect(queries[0].values[0]).toContain('OR 1=1');
    const failure = await fetch(`${root}/messages?q=fail`);
    expect(failure.status).toBe(500);
    expect(await failure.text()).not.toContain('private database detail');
  } finally { server.close(); errorLog.mockRestore(); }
});

test('missing audio file metadata returns 404', async () => {
  const { createApi } = require('../src/api');
  const app = express();
  app.use('/api/v1', createApi({
    pool: { query: async () => ({ rows: [{ filepath: null, mimetype: 'audio/ogg' }] }) },
    connectionStatus: { get: () => ({ state: 'READY' }) }
  }));
  const server = app.listen(0, '127.0.0.1');
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/audio/x/file`);
    expect(response.status).toBe(404);
  } finally { server.close(); errorLog.mockRestore(); }
});
