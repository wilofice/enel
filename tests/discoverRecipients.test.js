const { discoverRecipients } = require('../src/discoverRecipients');

const start = Date.parse('2026-01-01T00:00:00+01:00') / 1000;
function chat(id, messages, extra = {}) {
  return { id: { _serialized: id }, name: 'Contact', fetchMessages: jest.fn().mockResolvedValue(messages), ...extra };
}

test('selects only direct recipients with outgoing evidence in the Paris calendar year', async () => {
  const chats = [chat('123456789@c.us', [{ fromMe: true, timestamp: start }]),
    chat('987654321@c.us', [{ fromMe: false, timestamp: start + 1 }]),
    chat('123@g.us', [{ fromMe: true, timestamp: start }], { isGroup: true }),
    chat('456@newsletter', [{ fromMe: true, timestamp: start }])];
  const report = await discoverRecipients({ getChats: async () => chats }, { year: 2026 });
  expect(report.recipients).toHaveLength(1);
  expect(report.recipients[0].phone).toBe('+123456789');
  expect(chats[2].fetchMessages).not.toHaveBeenCalled();
  expect(report.exhaustive).toBe(false);
});

test('does not turn a LID into a phone number', async () => {
  const report = await discoverRecipients({ getChats: async () => [chat('123456789@lid', [{ fromMe: true, timestamp: start }])] }, { year: 2026 });
  expect(report.recipients[0].phone).toBeNull();
});

test('retains a partial result when one chat fails', async () => {
  const failed = chat('123456789@c.us', []);
  failed.fetchMessages.mockRejectedValue(new Error('private data'));
  const report = await discoverRecipients({ getChats: async () => [failed, chat('987654321@c.us', [{ fromMe: true, timestamp: start }])] }, { year: 2026 });
  expect(report.errors).toBe(1);
  expect(report.recipients).toHaveLength(1);
});
