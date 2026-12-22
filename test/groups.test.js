import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildTree, groupOptions, groupPath } from '../public/groups.js';

// ---------- Lógica pura del árbol ----------
const G = [
  { id: 1, name: 'Francia', parentId: null },
  { id: 2, name: 'marketing', parentId: 1 },
  { id: 3, name: 'contabilidad', parentId: 2 },
  { id: 4, name: 'nóminas', parentId: 3 },
  { id: 5, name: 'España', parentId: null },
];
const E = [
  { id: 10, name: 'PC Ana', host: '10.0.0.1', groupId: 4 },
  { id: 11, name: 'PC Luis', host: '10.0.0.2', groupId: 2 },
  { id: 12, name: 'Servidor', host: '10.0.0.3', groupId: null },
];

test('groupPath: ruta completa de un subgrupo profundo', () => {
  assert.equal(groupPath(G, 4), 'Francia / marketing / contabilidad / nóminas');
  assert.equal(groupPath(G, 5), 'España');
});

test('groupOptions: excluye el grupo y sus descendientes al mover', () => {
  const labels = groupOptions(G, 2).map((o) => o.label);
  assert.deepEqual(labels, ['España', 'Francia']);
});

test('buildTree: anida, cuenta el subárbol y separa sin grupo', () => {
  const { roots, ungrouped } = buildTree(G, E);
  assert.equal(roots.length, 2);
  const francia = roots.find((n) => n.group.name === 'Francia');
  assert.equal(francia.total, 2);
  assert.equal(francia.children[0].group.name, 'marketing');
  assert.equal(francia.children[0].children[0].children[0].entries[0].name, 'PC Ana');
  assert.deepEqual(ungrouped.map((e) => e.name), ['Servidor']);
});

test('buildTree con filtro: encuentra por entrada y por grupo', () => {
  const byEntry = buildTree(G, E, 'ana');
  assert.equal(byEntry.roots.length, 1);
  assert.equal(byEntry.roots[0].group.name, 'Francia');
  assert.equal(byEntry.ungrouped.length, 0);
  const byGroup = buildTree(G, E, 'contabilidad');
  assert.equal(byGroup.roots[0].children[0].children[0].total, 1);
  const none = buildTree(G, E, 'zzz');
  assert.equal(none.roots.length + none.ungrouped.length, 0);
});

// ---------- API + BD (servidor real, monousuario y multiusuario) ----------
function startServer(env) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vnsite-groups-'));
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
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('sin respuesta en /health');
}
const H = { 'Content-Type': 'application/json', 'x-requested-with': 'vnsite' };
async function call(port, method, p, body, cookie) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, {
    method, headers: { ...H, ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})),
    cookie: res.headers.get('set-cookie') };
}

test('grupos: crear anidados, mover, renombrar, borrar sin perder nada', async () => {
  const port = 18751;
  const { proc } = startServer({ HOST: '127.0.0.1', PORT: String(port), VNSITE_SINGLE_USER: '1' });
  try {
    await waitHealth(port, proc);
    const fr = await call(port, 'POST', '/api/groups', { name: 'Francia' });
    assert.equal(fr.status, 201);
    const mk = await call(port, 'POST', '/api/groups', { name: 'marketing', parentId: fr.data.id });
    const ct = await call(port, 'POST', '/api/groups', { name: 'contabilidad', parentId: mk.data.id });
    const nom = await call(port, 'POST', '/api/groups', { name: 'nóminas', parentId: ct.data.id });
    assert.equal(nom.status, 201);

    const pc = await call(port, 'POST', '/api/entries',
      { name: 'PC Ana', protocol: 'rdp', host: '10.0.0.1', port: 3389, groupId: nom.data.id });
    assert.equal(pc.status, 201);
    let { entries } = (await call(port, 'GET', '/api/entries')).data;
    assert.equal(entries[0].groupId, nom.data.id);

    // Renombrar y mover un grupo dentro de otro.
    assert.equal((await call(port, 'PUT', `/api/groups/${mk.data.id}`,
      { name: 'Marketing FR' })).status, 200);
    // Ciclo: Francia dentro de nóminas debe rechazarse.
    const cycle = await call(port, 'PUT', `/api/groups/${fr.data.id}`, { parentId: nom.data.id });
    assert.equal(cycle.status, 400);
    // Grupo padre inexistente rechazado.
    assert.equal((await call(port, 'POST', '/api/groups',
      { name: 'X', parentId: 9999 })).status, 400);
    // Entrada en grupo inexistente rechazada.
    assert.equal((await call(port, 'POST', '/api/entries',
      { name: 'Y', protocol: 'vnc', host: '10.0.0.9', port: 5900, groupId: 9999 })).status, 400);

    // Borrar contabilidad: nóminas y su PC suben a marketing, nada se pierde.
    assert.equal((await call(port, 'DELETE', `/api/groups/${ct.data.id}`)).status, 200);
    const { groups } = (await call(port, 'GET', '/api/groups')).data;
    assert.equal(groups.find((g) => g.id === nom.data.id).parentId, mk.data.id);
    assert.equal(groups.find((g) => g.id === mk.data.id).name, 'Marketing FR');
    ({ entries } = (await call(port, 'GET', '/api/entries')).data);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].groupId, nom.data.id);

    // Mover la entrada a sin grupo y borrar la raíz: todo sigue existiendo.
    await call(port, 'PUT', `/api/entries/${pc.data.id}`,
      { name: 'PC Ana', protocol: 'rdp', host: '10.0.0.1', port: 3389, groupId: null });
    await call(port, 'DELETE', `/api/groups/${fr.data.id}`);
    const after = (await call(port, 'GET', '/api/groups')).data.groups;
    assert.equal(after.find((g) => g.id === mk.data.id).parentId, null);
    ({ entries } = (await call(port, 'GET', '/api/entries')).data);
    assert.equal(entries[0].groupId, null);
  } finally { proc.kill(); }
});

test('grupos: aislamiento entre usuarios', async () => {
  const port = 18752;
  const { proc } = startServer({ HOST: '127.0.0.1', PORT: String(port),
    VNSITE_ADMIN_USER: 'admin', VNSITE_ADMIN_PASSWORD: 'admin-pass-123' });
  try {
    await waitHealth(port, proc);
    const login = await call(port, 'POST', '/api/login',
      { username: 'admin', password: 'admin-pass-123' });
    const adminCookie = login.cookie.split(';')[0];
    await call(port, 'POST', '/api/admin/users',
      { username: 'otro', password: 'otro-pass-123', role: 'user' }, adminCookie);
    const g = await call(port, 'POST', '/api/groups', { name: 'Privado' }, adminCookie);
    const login2 = await call(port, 'POST', '/api/login',
      { username: 'otro', password: 'otro-pass-123' });
    const otroCookie = login2.cookie.split(';')[0];
    // El otro usuario no ve el grupo ni puede usarlo ni borrarlo.
    assert.equal((await call(port, 'GET', '/api/groups', null, otroCookie)).data.groups.length, 0);
    assert.equal((await call(port, 'DELETE', `/api/groups/${g.data.id}`, null, otroCookie)).status, 404);
    assert.equal((await call(port, 'POST', '/api/entries',
      { name: 'Z', protocol: 'vnc', host: '10.0.0.5', port: 5900, groupId: g.data.id },
      otroCookie)).status, 400);
  } finally { proc.kill(); }
});

test('migración: BD anterior sin grupos conserva sus entradas', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vnsite-mig-'));
  // BD con el esquema anterior (sin tabla groups ni entries.group_id).
  const { DatabaseSync } = await import('node:sqlite');
  const old = new DatabaseSync(path.join(dataDir, 'vnsite.sqlite'));
  old.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      name TEXT NOT NULL, protocol TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL,
      username TEXT NOT NULL DEFAULT '', password_enc TEXT, ssh_key_enc TEXT,
      favorite INTEGER NOT NULL DEFAULT 0, last_used_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO users(username,password_hash,role) VALUES('jon','x','admin');
    INSERT INTO entries(user_id,name,protocol,host,port) VALUES(1,'PC viejo','rdp','10.0.0.7',3389);
  `);
  old.close();
  const port = 18753;
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: path.join(import.meta.dirname, '..'),
    env: { ...process.env, VNSITE_DATA_DIR: dataDir, HOST: '127.0.0.1',
      PORT: String(port), VNSITE_SINGLE_USER: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await waitHealth(port, proc);
    // El usuario local es nuevo; la entrada vieja sigue en la BD (de jon) y
    // el esquema ya tiene groups + group_id: crear un grupo funciona.
    const g = await call(port, 'POST', '/api/groups', { name: 'Francia' });
    assert.equal(g.status, 201);
    const check = new DatabaseSync(path.join(dataDir, 'vnsite.sqlite'), { readOnly: true });
    const row = check.prepare('SELECT name, group_id FROM entries').get();
    assert.equal(row.name, 'PC viejo');
    assert.equal(row.group_id, null);
    check.close();
  } finally { proc.kill(); }
});
