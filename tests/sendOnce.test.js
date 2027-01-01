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
  expect(client.sendMessage).toHaveBeenCalledWith('id@c.us', 'Bonne année !');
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
