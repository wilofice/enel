describe('collection mode', () => {
  test('overrides legacy config with safe collection settings', () => {
    const config = require('../src/config');
    expect(config.collectionMode).toBe(true);
    expect(config.generateReplies).toBe(false);
    expect(config.skipVectorJob).toBe(true);
    expect(config.skipFetchHistory).toBe(true);
    expect(config.transcribeAudio).toBe(false);
    expect(config.ignoreShortMessages).toBe(false);
    expect(config.plugins).toEqual([]);
  });

  test('blocks programmatic WhatsApp sends', async () => {
    const client = { sendMessage: jest.fn() };
    const { sendMessage } = require('../src/send');
    await expect(sendMessage(client, '123@c.us', 'hello')).rejects.toThrow('collection mode');
    expect(client.sendMessage).not.toHaveBeenCalled();
  });
});
