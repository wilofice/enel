const { validateRecipient, sendOnce } = require('../src/sendOnce');

test('terminal diagnostic records only permitted events and no supplied content', () => {
  const { terminalLogRecord } = require('../src/sendOnce');
  expect(terminalLogRecord('send_returned', { qr: 'secret', message: 'private' })).toEqual({ event: 'send_returned' });
  expect(terminalLogRecord('secret')).toBeNull();
});

test('requires a valid international number', () => {
  expect(validateRecipient('+33612345678')).toBe('33612345678');
  expect(() => validateRecipient('123')).toThrow();
});

test('sends exactly the supplied message to the resolved account', async () => {
  const client = { getNumberId: jest.fn().mockResolvedValue({ _serialized: 'id@c.us' }), sendMessage: jest.fn().mockResolvedValue({ id: { _serialized: 'sent' } }) };
  await sendOnce(client, '+33612345678', 'Bonne année !');
  expect(client.sendMessage).toHaveBeenCalledTimes(1);
  expect(client.sendMessage).toHaveBeenCalledWith('id@c.us', 'Bonne année !', { waitUntilMsgSent: true });
});

test('waits for the send result before returning to terminal shutdown', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const client = {
    getNumberId: async () => ({ _serialized: 'id@c.us' }),
    sendMessage: (id, text, options) => options?.waitUntilMsgSent ? pending : Promise.resolve({ ack: 0 })
  };
  let returned = false;
  const operation = sendOnce(client, '+33612345678', 'Test').then(() => { returned = true; });
  await new Promise(resolve => setImmediate(resolve));
  expect(returned).toBe(false);
  finish({ ack: 1 });
  await operation;
  expect(returned).toBe(true);
});

test('waits for server acknowledgement of this message and removes its listener', async () => {
  const { EventEmitter } = require('events');
  const { waitForServerAck } = require('../src/sendOnce');
  const client = new EventEmitter();
  const waiting = waitForServerAck(client, { id: { _serialized: 'test-id' }, ack: 0 }, 1000);
  client.emit('message_ack', { id: { _serialized: 'other' } }, 2);
  expect(client.listenerCount('message_ack')).toBe(1);
  client.emit('message_ack', { id: { _serialized: 'test-id' } }, 1);
  await expect(waiting).resolves.toBe(1);
  expect(client.listenerCount('message_ack')).toBe(0);
});

test('reports uncertain sending after missing acknowledgement without another send', async () => {
  const { EventEmitter } = require('events');
  const { waitForServerAck } = require('../src/sendOnce');
  const client = new EventEmitter();
  await expect(waitForServerAck(client, { id: { _serialized: 'test-id' }, ack: 0 }, 10)).rejects.toThrow('incertain');
  expect(client.listenerCount('message_ack')).toBe(0);
});

test('does not send if the number is not on WhatsApp', async () => {
  const client = { getNumberId: jest.fn().mockResolvedValue(null), sendMessage: jest.fn() };
  await expect(sendOnce(client, '+33612345678', 'Bonne année !')).rejects.toThrow();
  expect(client.sendMessage).not.toHaveBeenCalled();
});

test('does not report success when the library returns no message', async () => {
  const client = { getNumberId: jest.fn().mockResolvedValue({ _serialized: 'id@c.us' }), sendMessage: jest.fn().mockResolvedValue(null) };
  await expect(sendOnce(client, '+33612345678', 'Test')).rejects.toThrow('résultat');
});

test('repeated ready events cause only one automatic send', async () => {
  const { createAutoSender } = require('../src/sendOnce');
  const client = { getNumberId: jest.fn().mockResolvedValue({ _serialized: 'id@c.us' }), sendMessage: jest.fn().mockResolvedValue({}) };
  const send = createAutoSender(client, '+33612345678', 'Message test');
  await Promise.all([send(), send()]);
  expect(client.sendMessage).toHaveBeenCalledTimes(1);
});
