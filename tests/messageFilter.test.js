test('collection accepts short and group messages but excludes status and newsletters', () => {
  const { isRealContactMessage } = require('../src/waClient');
  expect(isRealContactMessage({ from: '123@c.us', body: 'a' })).toBe(true);
  expect(isRealContactMessage({ from: '123@g.us', body: 'ok' })).toBe(true);
  expect(isRealContactMessage({ from: 'status@broadcast', body: 'ok' })).toBe(false);
  expect(isRealContactMessage({ from: '123@newsletter', body: 'ok' })).toBe(false);
});
