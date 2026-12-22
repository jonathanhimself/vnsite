import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  buildExport, parseImport, mergeImport, AddressBookImportError,
} from '../address-book-transfer.js';

const G = [
  { id: 1, name: 'Francia', parentId: null },
  { id: 2, name: 'marketing', parentId: 1 },
  { id: 3, name: 'contabilidad', parentId: 2 },
  { id: 4, name: 'Homelab', parentId: null },
];
const E = [
  { id: 10, name: 'PC Ana', protocol: 'rdp', host: '10.0.0.1', port: 3389, username: 'ana', favorite: 1, hasPassword: true, groupId: 3 },
  { id: 11, name: 'web-1', protocol: 'ssh', host: '192.168.8.23', port: 22, username: 'root', favorite: 0, hasSshKey: true, groupId: 4 },
  { id: 12, name: 'Suelto', protocol: 'vnc', host: '10.0.0.9', port: 5900, username: '', favorite: 0, groupId: null },
];

test('exportar: formato versionado, subgrupos anidados y sin secretos', () => {
  const data = buildExport(G, E, '2026-12-22T22:00:00.000Z');
  assert.equal(data.format, 'vnsite-address-book');
  assert.equal(data.version, 1);
  const francia = data.groups.find((g) => g.name === 'Francia');
  const ana = francia.groups[0].groups[0].entries[0];
  assert.equal(ana.name, 'PC Ana');
  assert.equal(ana.hasPassword, true);
  assert.equal(data.entries[0].name, 'Suelto');
  const text = JSON.stringify(data);
  assert.ok(!/"password"\s*:/.test(text), 'ninguna contraseña en el JSON');
  assert.ok(!/sshKey|password_enc|ssh_key_enc/.test(text), 'ninguna clave en el JSON');
});

test('ida y vuelta: importar el export en una libreta vacía la reproduce', () => {
  const parsed = parseImport(buildExport(G, E));
  const groups = [];
  const entries = [];
  let nextId = 1;
  const summary = mergeImport(parsed, [], [], {
    createGroup: (name, parentId) => {
      const id = nextId++;
      groups.push({ id, name, parentId });
      return id;
    },
    createEntry: (e, groupId) => entries.push({ ...e, groupId }),
  });
  assert.deepEqual(summary, { groupsCreated: 4, groupsReused: 0, entriesImported: 3, entriesSkipped: 0 });
  const contabilidad = groups.find((g) => g.name === 'contabilidad');
  const marketing = groups.find((g) => g.name === 'marketing');
  const francia = groups.find((g) => g.name === 'Francia');
  assert.equal(contabilidad.parentId, marketing.id);
  assert.equal(marketing.parentId, francia.id);
  assert.equal(entries.find((e) => e.name === 'PC Ana').groupId, contabilidad.id);
  assert.equal(entries.find((e) => e.name === 'Suelto').groupId, null);
});

test('importar sobre lo existente: reutiliza grupos y salta duplicados', () => {
  const parsed = parseImport(buildExport(G, E));
  const created = [];
  const summary = mergeImport(parsed, G, E, {
    createGroup: (name, parentId) => { created.push(name); return 99; },
    createEntry: () => { throw new Error('no debe crear duplicados'); },
  });
  assert.deepEqual(summary, { groupsCreated: 0, groupsReused: 4, entriesImported: 0, entriesSkipped: 3 });
  assert.deepEqual(created, []);
});

test('archivo inválido: se rechaza entero con mensaje claro', () => {
  assert.throws(() => parseImport({ hola: 1 }), AddressBookImportError);
  assert.throws(() => parseImport({ format: 'vnsite-address-book', version: 99 }), /no soportada/);
  assert.throws(() => parseImport({
    format: 'vnsite-address-book', version: 1,
    entries: [{ name: 'X', protocol: 'telnet', host: '10.0.0.1', port: 23 }],
  }), /protocolo no válido/);
  assert.throws(() => parseImport({
    format: 'vnsite-address-book', version: 1,
    groups: [{ name: 'G', entries: [{ name: 'X', protocol: 'vnc', host: 'mal host!', port: 5900 }] }],
  }), /host no válido/);
});

// ---------- API real: exportar, importar en otra libreta, duplicados ----------
function startServer(port) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vnsite-transfer-'));
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: path.join(import.meta.dirname, '..'),
    env: { ...process.env, VNSITE_DATA_DIR: dataDir, HOST: '127.0.0.1', PORT: String(port), VNSITE_SINGLE_USER: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return proc;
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
async function call(port, method, p, body) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, {
    method, headers: H, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('API: exportar sin contraseñas e importar fusionando sin duplicar', async () => {
  const portA = 18761;
  const portB = 18762;
  const a = startServer(portA);
  const b = startServer(portB);
  try {
    await waitHealth(portA, a);
    await waitHealth(portB, b);
    const fr = await call(portA, 'POST', '/api/groups', { name: 'Francia' });
    const ct = await call(portA, 'POST', '/api/groups', { name: 'contabilidad', parentId: fr.data.id });
    await call(portA, 'POST', '/api/entries', {
      name: 'PC Ana', protocol: 'rdp', host: '10.0.0.1', port: 3389,
      username: 'ana', password: 'secreto-que-no-debe-salir', groupId: ct.data.id,
    });
    await call(portA, 'POST', '/api/entries', {
      name: 'Suelto', protocol: 'vnc', host: '10.0.0.9', port: 5900,
    });

    const exported = await call(portA, 'GET', '/api/address-book/export');
    assert.equal(exported.status, 200);
    assert.ok(!JSON.stringify(exported.data).includes('secreto-que-no-debe-salir'),
      'la contraseña guardada no aparece en el export');

    // Importar en la libreta vacía de B: se reproduce entera.
    const first = await call(portB, 'POST', '/api/address-book/import', exported.data);
    assert.equal(first.status, 200);
    assert.deepEqual(
      { g: first.data.groupsCreated, e: first.data.entriesImported, s: first.data.entriesSkipped },
      { g: 2, e: 2, s: 0 });
    const groupsB = (await call(portB, 'GET', '/api/groups')).data.groups;
    const entriesB = (await call(portB, 'GET', '/api/entries')).data.entries;
    assert.equal(groupsB.length, 2);
    assert.equal(entriesB.length, 2);
    const anaB = entriesB.find((e) => e.name === 'PC Ana');
    assert.equal(anaB.hasPassword, false, 'la contraseña no viaja: hay que reintroducirla');
    assert.equal(groupsB.find((g) => g.id === anaB.groupId).name, 'contabilidad');

    // Reimportar lo mismo: todo duplicado, nada nuevo.
    const again = await call(portB, 'POST', '/api/address-book/import', exported.data);
    assert.equal(again.status, 200);
    assert.equal(again.data.entriesImported, 0);
    assert.equal(again.data.entriesSkipped, 2);
    assert.equal((await call(portB, 'GET', '/api/entries')).data.entries.length, 2);

    // Archivo inválido: 400 y la libreta intacta.
    const bad = await call(portB, 'POST', '/api/address-book/import', { format: 'otra-cosa' });
    assert.equal(bad.status, 400);
    assert.equal((await call(portB, 'GET', '/api/entries')).data.entries.length, 2);
  } finally {
    a.kill();
    b.kill();
  }
});

test('UI: botones Importar y Exportar con flecha en la cabecera del panel', () => {
  const root = path.join(import.meta.dirname, '..');
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
  const panel = html.slice(html.indexOf('<section id="address-page"'),
    html.indexOf('id="ap-search"'));
  assert.ok(panel.includes('id="ap-import"') && panel.includes('⬇') && panel.includes('Importar'));
  assert.ok(panel.includes('id="ap-export"') && panel.includes('⬆') && panel.includes('Exportar'));
  assert.ok(panel.includes('id="ap-import-file"'));
  assert.ok(app.includes("api('/api/address-book/export')"));
  assert.ok(app.includes("api('/api/address-book/import'"));
});
