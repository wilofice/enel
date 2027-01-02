test('agent bridge only builds allowlisted local read URLs', () => {
  const { buildUrl } = require('../src/agentBridge');
  expect(buildUrl('get_conversation', { id: 'group@chat', limit: 10 }).href)
    .toContain('/api/v1/conversations/group%40chat/messages?limit=10');
  expect(() => buildUrl('delete_message', { id: '1' })).toThrow();
});
