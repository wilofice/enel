import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['src/agentBridge.js'],
  cwd: process.cwd()
});
const client = new Client({ name: 'enel-smoke-test', version: '1.0.0' });
try {
  await client.connect(transport);
  const result = await client.listTools();
  const expected = ['get_status', 'search_contacts', 'get_messages', 'get_conversation',
    'search_messages', 'get_audio_messages', 'get_statistics'];
  if (expected.some(name => !result.tools.some(tool => tool.name === name))) {
    throw new Error('Missing ENEL MCP tool');
  }
  console.log(`MCP tools available: ${result.tools.length}`);
} finally {
  await client.close();
}
