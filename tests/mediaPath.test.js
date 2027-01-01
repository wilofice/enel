test('media storage path stays inside its configured root for hostile IDs', () => {
  const path = require('path');
  const { mediaPath } = require('../src/messageLogger');
  const root = path.resolve(__dirname, '..', 'data');
  const result = mediaPath(root, '../../outside', '../../msg', 1735689600, 'audio/ogg');
  expect(result.startsWith(root + path.sep)).toBe(true);
  expect(result).toMatch(/\.ogg$/);
  expect(result).not.toContain('..');
});
