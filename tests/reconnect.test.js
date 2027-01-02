jest.mock('whatsapp-web.js', () => {
  const { EventEmitter } = require('events');
  const clients = [];
  class Client extends EventEmitter {
    constructor() { super(); clients.push(this); }
    initialize() { return Promise.resolve(); }
    destroy() { return Promise.resolve(); }
    getChats() { return Promise.resolve([]); }
  }
  return { Client, LocalAuth: class LocalAuth {}, clients };
});

test('exits for service restart after bounded reconnect attempts', async () => {
  jest.useFakeTimers();
  const exit = jest.spyOn(process, 'exit').mockImplementation(() => {});
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const { clients } = require('whatsapp-web.js');
  const initWhatsApp = require('../src/waClient');
  try {
    const ready = initWhatsApp();
    clients[0].emit('ready');
    await ready;
    clients[0].emit('disconnected');
    for (const delay of [5000, 10000, 20000, 40000, 60000]) {
      await jest.advanceTimersByTimeAsync(delay);
      clients.at(-1).emit('error', new Error('offline'));
    }
    expect(exit).toHaveBeenCalledWith(1);
  } finally {
    exit.mockRestore(); warn.mockRestore(); error.mockRestore(); log.mockRestore();
    jest.useRealTimers();
  }
});
