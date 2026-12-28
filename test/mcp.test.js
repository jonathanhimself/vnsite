import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.VNSITE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vnsite-mcp-'));
const { q, ensureSingleUser, encryptSecret } = await import('../db.js');
const { handleMcpMessage, MCP_TOOLS } = await import('../mcp.js');
let user;
before(() => {
  user = ensureSingleUser();
  q.createEntry({ user_id: user.id, name: 'srv-ssh', protocol: 'ssh', host: '127.0.0.1',
    port: 22, username: 'jon', password_enc: encryptSecret('secreto'), favorite: 0, group_id: null });
  q.createEntry({ user_id: user.id, name: 'pc-vnc', protocol: 'vnc', host: '127.0.0.1',
    port: 59999, username: '', password_enc: null, favorite: 0, group_id: null });
});
const call = (method, params) => handleMcpMessage(user, { jsonrpc: '2.0', id: 1, method, params });

test('initialize y tools/list', async () => {
  const init = await call('initialize', { protocolVersion: '2025-03-26' });
  assert.equal(init.result.serverInfo.name, 'vnsite');
  const list = await call('tools/list');
  assert.deepEqual(list.result.tools.map((t) => t.name),
    ['list_entries', 'entry_info', 'tcp_check', 'ssh_exec', 'ssh_list_files']);
  assert.equal(MCP_TOOLS.length, 5);
});
test('list_entries no filtra secretos', async () => {
  const out = await call('tools/call', { name: 'list_entries', arguments: {} });
  const text = out.result.content[0].text;
  assert.ok(!text.includes('secreto'));
  assert.equal(out.result.structuredContent.entries.length, 2);
  assert.equal(out.result.structuredContent.entries.find((e) => e.name === 'srv-ssh').hasPassword, true);
});
test('tcp_check puerto cerrado y ssh_exec sin entrada', async () => {
  const chk = await call('tools/call', { name: 'tcp_check', arguments: { name: 'pc-vnc', timeoutMs: 500 } });
  assert.equal(chk.result.structuredContent.reachable, false);
  const bad = await call('tools/call', { name: 'ssh_exec', arguments: { name: 'no-existe', command: 'id' } });
  assert.equal(bad.result.isError, true);
});
test('notificación sin respuesta y método desconocido', async () => {
  assert.equal(await handleMcpMessage(user,
    { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const out = await call('resources/list');
  assert.equal(out.error.code, -32601);
});
