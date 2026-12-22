import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function startServer(env) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vnsite-single-'));
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: path.join(import.meta.dirname, '..'),
    env: { ...process.env, VNSITE_DATA_DIR: dataDir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { proc, dataDir };
}

async function waitHealth(port, proc) {
  for (let i = 0; i < 50; i++) {
    if (proc.exitCode !== null) throw new Error('el servidor salió antes de responder');
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('sin respuesta en /health');
}

test('monousuario: /api/me sin login y libreta usable', async () => {
  const port = 18741;
  const { proc } = startServer({ HOST: '127.0.0.1', PORT: String(port), VNSITE_SINGLE_USER: '1' });
  try {
    await waitHealth(port, proc);
    const me = await (await fetch(`http://127.0.0.1:${port}/api/me`)).json();
    assert.equal(me.user.username, 'local');
    assert.equal(me.singleUser, true);
    const created = await fetch(`http://127.0.0.1:${port}/api/entries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-requested-with': 'vnsite' },
      body: JSON.stringify({ name: 'PC prueba', protocol: 'rdp', host: '192.0.2.10', port: 3389 }),
    });
    assert.equal(created.status, 201);
    const { entries } = await (await fetch(`http://127.0.0.1:${port}/api/entries`)).json();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, 'PC prueba');
  } finally {
    proc.kill();
  }
});

test('monousuario fuera de loopback: el servidor aborta', async () => {
  const { proc } = startServer({ HOST: '0.0.0.0', PORT: '18742', VNSITE_SINGLE_USER: '1' });
  const code = await new Promise((r) => proc.on('exit', r));
  assert.equal(code, 1);
});
