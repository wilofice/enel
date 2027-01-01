test('configured browser path takes precedence for WhatsApp', () => {
  const { browserExecutable } = require('../src/waClient');
  const previous = process.env.ENEL_CHROME_PATH;
  process.env.ENEL_CHROME_PATH = 'C:\\Browsers\\chrome.exe';
  try { expect(browserExecutable()).toBe('C:\\Browsers\\chrome.exe'); }
  finally {
    if (previous === undefined) delete process.env.ENEL_CHROME_PATH;
    else process.env.ENEL_CHROME_PATH = previous;
  }
});
