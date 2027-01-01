test('connection state exposes only known states and a timestamp', () => {
  const status = require('../src/connectionStatus');
  expect(status.get().state).toBe('STARTING');
  status.set('WAITING_QR');
  expect(status.get()).toEqual(expect.objectContaining({ state: 'WAITING_QR', changedAt: expect.any(String) }));
  expect(() => status.set('UNKNOWN')).toThrow();
});
