import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  buildExport, parseImport, mergeImport, AddressBookImportError,
  encryptExport, decryptExport, isEncryptedExport,
} from '../address-book-transfer.js';
import {
  encryptAddressBook, decryptAddressBook, isEncryptedExport as isEncryptedClient,
  saveTextFile, saveCapability, saveViaNative,
} from '../public/address-book-crypto.js';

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
  assert.ok(html.includes('id="export-dialog"') && html.includes('id="export-secrets"'));
  assert.ok(html.includes('Incluir contraseñas'));
  assert.ok(html.includes('id="import-passphrase-dialog"'));
  assert.ok(app.includes('pickSaveHandle') && app.includes('encryptAddressBook'));
  const gtk = fs.readFileSync(path.join(root, 'gtk/vnsite_gtk.py'), 'utf8');
  assert.ok(gtk.includes('download-started') && gtk.includes('FileChooserNative'));
});

const SECRET_E = [
  { id: 10, name: 'PC Ana', protocol: 'rdp', host: '10.0.0.1', port: 3389, username: 'ana', favorite: 1, password: 'clave-ana-que-no-debe-verse', groupId: 3 },
  { id: 11, name: 'web-1', protocol: 'ssh', host: '192.168.8.23', port: 22, username: 'root', favorite: 0, sshKey: '-----BEGIN OPENSSH PRIVATE KEY-----falsa', sshPassphrase: 'frase-clave-ssh', groupId: 4 },
  { id: 12, name: 'Suelto', protocol: 'vnc', host: '10.0.0.9', port: 5900, username: '', favorite: 0, groupId: null },
];

test('cifrado cliente: ida y vuelta con subgrupos y sin secretos en claro', async () => {
  const plain = buildExport(G, SECRET_E, '2026-12-22T23:00:00.000Z', { includeSecrets: true });
  const envelope = await encryptAddressBook(plain, 'frase de paso larga');
  assert.equal(envelope.encrypted, true);
  assert.equal(envelope.version, 2);
  assert.equal(envelope.encryption.algorithm, 'AES-GCM');
  assert.equal(envelope.encryption.iterations, 600000);
  assert.ok(isEncryptedClient(envelope) && isEncryptedExport(envelope));
  const text = JSON.stringify(envelope);
  assert.ok(!text.includes('clave-ana-que-no-debe-verse'));
  assert.ok(!text.includes('OPENSSH PRIVATE KEY'));
  assert.ok(!text.includes('frase-clave-ssh'));
  assert.ok(!text.includes('PC Ana'), 'ni los nombres se ven en el sobre');

  const back = await decryptAddressBook(envelope, 'frase de paso larga');
  const parsed = parseImport(back);
  const ana = parsed.groups[0].groups[0].groups[0].entries[0];
  assert.equal(ana.name, 'PC Ana');
  assert.equal(ana.password, 'clave-ana-que-no-debe-verse');
  const web = parsed.groups.find((g) => g.name === 'Homelab').entries[0];
  assert.ok(web.sshKey.includes('OPENSSH'));
  assert.equal(web.sshPassphrase, 'frase-clave-ssh');
});

test('cifrado: frase incorrecta, cliente y servidor, error claro', async () => {
  const plain = buildExport(G, SECRET_E, undefined, { includeSecrets: true });
  const envelope = await encryptAddressBook(plain, 'la buena frase');
  await assert.rejects(() => decryptAddressBook(envelope, 'la mala frase'),
    /Frase de paso incorrecta/);
  assert.throws(() => decryptExport(envelope, 'la mala frase'),
    /Frase de paso incorrecta/);
  // Compatibilidad cruzada: sobre del servidor, descifrado en cliente.
  const serverEnvelope = encryptExport(plain, 'frase del servidor');
  assert.ok(!JSON.stringify(serverEnvelope).includes('clave-ana-que-no-debe-verse'));
  const back = await decryptAddressBook(serverEnvelope, 'frase del servidor');
  assert.equal(back.secretsIncluded, true);
  const back2 = decryptExport(envelope, 'la buena frase');
  assert.equal(back2.secretsIncluded, true);
});

test('compatibilidad v1: sin cifrar sigue igual y los secretos en claro se ignoran', () => {
  const v1 = buildExport(G, E);
  assert.equal(v1.version, 1);
  assert.ok(!('secretsIncluded' in v1));
  const parsed = parseImport({
    format: 'vnsite-address-book', version: 1,
    entries: [{ name: 'X', protocol: 'vnc', host: '10.0.0.1', port: 5900, password: 'en-claro' }],
  });
  assert.ok(!('password' in parsed.entries[0]), 'secreto en claro ignorado');
});

test('guardar eligiendo carpeta: selector simulado y descarga de respaldo', async () => {
  const written = [];
  const envPicker = {
    showSaveFilePicker: async (opts) => {
      assert.equal(opts.suggestedName, 'libreta.json');
      return {
        name: 'libreta.json',
        createWritable: async () => ({
          write: async (text) => written.push(text),
          close: async () => {},
          abort: async () => {},
        }),
      };
    },
  };
  assert.equal(await saveTextFile('{"a":1}', 'libreta.json', envPicker), 'picker');
  assert.deepEqual(written, ['{"a":1}']);

  let clicked = false;
  const envDownload = {
    Blob: class { constructor(parts) { this.parts = parts; } },
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
    document: {
      createElement: () => ({ click() { clicked = true; }, remove() {} }),
      body: { appendChild() {} },
    },
  };
  assert.equal(await saveTextFile('{}', 'libreta.json', envDownload), 'download');
  assert.ok(clicked);
});

test('API: exportar cifrado e importar con frase; frase mala no toca nada', async () => {
  const portA = 18763;
  const portB = 18764;
  const a = startServer(portA);
  const b = startServer(portB);
  try {
    await waitHealth(portA, a);
    await waitHealth(portB, b);
    const fr = await call(portA, 'POST', '/api/groups', { name: 'Francia' });
    const ct = await call(portA, 'POST', '/api/groups', { name: 'contabilidad', parentId: fr.data.id });
    await call(portA, 'POST', '/api/entries', {
      name: 'PC Ana', protocol: 'rdp', host: '10.0.0.1', port: 3389,
      username: 'ana', password: 'secreto-cifrado-123', groupId: ct.data.id,
    });

    // Cifrado en el servidor (respaldo sin WebCrypto).
    const exported = await call(portA, 'POST', '/api/address-book/export',
      { includeSecrets: true, passphrase: 'frase de paso buena' });
    assert.equal(exported.status, 200);
    assert.equal(exported.data.encrypted, true);
    assert.ok(!JSON.stringify(exported.data).includes('secreto-cifrado-123'));

    // Sin frase: el servidor pide la frase y no importa nada.
    const noPass = await call(portB, 'POST', '/api/address-book/import', exported.data);
    assert.equal(noPass.status, 400);
    assert.match(noPass.data.error, /frase de paso/);
    // Frase incorrecta: error claro y libreta intacta.
    const badPass = await call(portB, 'POST', '/api/address-book/import',
      { data: exported.data, passphrase: 'frase equivocada' });
    assert.equal(badPass.status, 400);
    assert.match(badPass.data.error, /Frase de paso incorrecta/);
    assert.equal((await call(portB, 'GET', '/api/entries')).data.entries.length, 0);

    // Frase buena: entra con contraseña guardada.
    const ok = await call(portB, 'POST', '/api/address-book/import',
      { data: exported.data, passphrase: 'frase de paso buena' });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.entriesImported, 1);
    const entriesB = (await call(portB, 'GET', '/api/entries')).data.entries;
    assert.equal(entriesB[0].hasPassword, true, 'la contraseña importada queda guardada');
    // Y al conectar, B entrega la contraseña original a su dueño.
    const connect = await call(portB, 'POST', `/api/entries/${entriesB[0].id}/connect`, {});
    assert.equal(connect.data.entry.password, 'secreto-cifrado-123');

    // Camino cliente: A entrega con secretos a su dueño, el cliente
    // cifra y B importa ya descifrado.
    const plain = await call(portA, 'POST', '/api/address-book/export', { includeSecrets: true });
    assert.equal(plain.data.secretsIncluded, true);
    const envelope = await encryptAddressBook(plain.data, 'otra frase larga');
    const decrypted = await decryptAddressBook(envelope, 'otra frase larga');
    const again = await call(portB, 'POST', '/api/address-book/import', decrypted);
    assert.equal(again.status, 200);
    assert.equal(again.data.entriesSkipped, 1, 'duplicado saltado, sin pisar la contraseña');
  } finally {
    a.kill();
    b.kill();
  }
});

test('GTK: download-started va en WebContext y no puede impedir el arranque', () => {
  const root = path.join(import.meta.dirname, '..');
  const gtk = fs.readFileSync(path.join(root, 'gtk/vnsite_gtk.py'), 'utf8');
  // Regresión 0.2.10: la señal es de WebContext; en WebView lanza
  // TypeError en do_activate y la app no arranca en Debian 13.
  assert.ok(!gtk.includes('webview.connect("download-started"'));
  assert.ok(gtk.includes('webview.get_context()'));
  assert.ok(gtk.includes('connect_optional(context, "download-started"'));
  // Defensa: conectar señales opcionales nunca debe tumbar el arranque.
  assert.ok(/def connect_optional[\s\S]*?except TypeError/.test(gtk));
});

test('guardar: en GTK manda el puente nativo, no la descarga blob', async () => {
  // Regresión: exportar en la .deb no abría el explorador. La descarga
  // blob no llegaba a download-started (y el interceptor de enlaces
  // externos la bloqueaba), así que ahora la página pide el guardado
  // por el puente JS->Python y Python abre el diálogo nativo.
  let posted = null;
  const listeners = {};
  const envNative = {
    webkit: { messageHandlers: { vnsiteSaveFile: {
      postMessage: (msg) => {
        posted = JSON.parse(msg);
        listeners['vnsite-save-result'](
          { detail: { status: 'saved', name: posted.filename } });
      },
    } } },
    addEventListener: (name, fn) => { listeners[name] = fn; },
    removeEventListener: (name) => { delete listeners[name]; },
  };
  assert.equal(saveCapability(envNative), 'native');
  assert.equal(await saveTextFile('{"a":1}', 'libreta.json', envNative), 'native');
  assert.deepEqual(posted, { filename: 'libreta.json', text: '{"a":1}' });

  // Cancelar en el diálogo nativo = AbortError, como en el selector web.
  const envCancel = {
    ...envNative,
    webkit: { messageHandlers: { vnsiteSaveFile: {
      postMessage: () => listeners['vnsite-save-result'](
        { detail: { status: 'cancelled' } }),
    } } },
  };
  await assert.rejects(() => saveViaNative('{}', 'x.json', envCancel),
    (err) => err.name === 'AbortError');

  // Sin puente ni selector (HTTP en IP interna): descarga, y la UI lo
  // avisa antes en el propio diálogo de exportar.
  assert.equal(saveCapability({}), 'download');
  assert.equal(saveCapability({ showSaveFilePicker: async () => null }), 'picker');
  const root = path.join(import.meta.dirname, '..');
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
  assert.ok(html.includes('id="export-save-note"'));
  assert.ok(app.includes("saveCapability() === 'download'"));
  assert.ok(app.includes('carpeta de descargas'));
  assert.ok(app.includes('saveViaNative'));

  const gtk = fs.readFileSync(path.join(root, 'gtk/vnsite_gtk.py'), 'utf8');
  assert.ok(gtk.includes('"vnsiteSaveFile", "vnsiteMonitors"'));
  assert.ok(gtk.includes('register_script_message_handler(handler'));
  assert.ok(gtk.includes('script-message-received::vnsiteSaveFile'));
  assert.ok(gtk.includes('user_content_manager=manager'));
  // El interceptor de enlaces externos ya no se traga los blob:/data:.
  assert.ok(gtk.includes('uri.startswith(("http://", "https://"')) ;
  assert.ok(!gtk.includes('not uri.startswith(f"http://127.0.0.1:{self.port}/"):\n                Gio.AppInfo'));
});
