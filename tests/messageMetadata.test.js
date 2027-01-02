test('outgoing group messages retain the real sender ID', async () => {
  const { pool } = require('../src/db');
  const query = jest.spyOn(pool, 'query').mockResolvedValue({ rows: [], rowCount: 1 });
  const { storeMessage } = require('../src/messageLogger');
  try {
    await storeMessage({ id: { _serialized: 'msg-1' }, fromMe: true,
      from: 'self@c.us', to: 'group@g.us', timestamp: 1735689600, body: 'ok', type: 'chat' });
    expect(query.mock.calls[1][1][5]).toBe('self@c.us');
  } finally { query.mockRestore(); }
});

test('slow media download does not delay message persistence in collection mode', async () => {
  const { pool } = require('../src/db');
  const query = jest.spyOn(pool, 'query').mockResolvedValue({ rows: [], rowCount: 0 });
  const { logMessageDetails } = require('../src/messageLogger');
  try {
    const msg = { id: { _serialized: 'msg-2' }, fromMe: false, from: '123@c.us',
      timestamp: 1735689600, body: '', type: 'ptt', hasMedia: true,
      downloadMedia: () => new Promise(() => {}) };
    const completed = await Promise.race([
      logMessageDetails(msg).then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 100))
    ]);
    expect(completed).toBe(true);
  } finally { query.mockRestore(); }
});
