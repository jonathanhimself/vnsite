import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const conf = JSON.parse(read('windows/src-tauri/tauri.conf.json'));
const capability = JSON.parse(read('windows/src-tauri/capabilities/default.json'));
const lib = read('windows/src-tauri/src/lib.rs');
// El workflow vive en windows/ci/ porque la integración de GitHub no
// puede escribir en .github/workflows; se copia allí una sola vez.
const workflow = read('windows/ci/windows.yml');

// Pedido de Jon (23-12-2026): app de escritorio Windows de vnsite, como
// la .deb pero con Tauri/WebView2, prototipo en rama sin mergear.

test('windows: Tauri con título, identificador e instaladores NSIS y MSI', () => {
  assert.equal(conf.productName, 'vnsite');
  assert.equal(conf.identifier, 'pro.gutierrez.vnsite');
  assert.deepEqual(conf.bundle.targets, ['nsis', 'msi']);
  assert.equal(conf.bundle.windows.nsis.installMode, 'currentUser');
  assert.ok(lib.includes('.title("Cliente VNC/RDP/SSH")'));
});

test('windows: backend monousuario en loopback con Node sidecar', () => {
  assert.deepEqual(conf.bundle.externalBin, ['binaries/node']);
  assert.ok(lib.includes('.env("HOST", "127.0.0.1")'));
  assert.ok(lib.includes('.env("VNSITE_SINGLE_USER", "1")'));
  assert.ok(lib.includes('LOCALAPPDATA'), 'datos en %LOCALAPPDATA%\\vnsite');
  assert.ok(lib.includes('free_port()'), 'puerto libre en loopback');
  assert.ok(lib.includes('/health'), 'espera a que el backend responda');
  assert.ok(lib.includes('CREATE_NO_WINDOW'), 'sin ventana de consola');
});

test('windows: el backend y el cliente viajan como recursos', () => {
  const resources = conf.bundle.resources;
  assert.equal(resources['../../server.js'], 'app/server.js');
  assert.equal(resources['../../public'], 'app/public');
  assert.equal(resources['../../node_modules'], 'app/node_modules');
});

test('windows: puente de guardar equivalente al GTK, sin tocar el frontend', () => {
  // La página ya habla con window.webkit.messageHandlers.vnsiteSaveFile
  // y espera vnsite-save-result; Rust inyecta ese objeto y reenvía al
  // comando save_file, que abre el diálogo nativo.
  assert.ok(lib.includes('window.webkit.messageHandlers.vnsiteSaveFile'));
  assert.ok(lib.includes("invoke('save_file'"));
  assert.ok(lib.includes('vnsite-save-result'));
  assert.ok(lib.includes('AsyncFileDialog'), 'diálogo nativo de guardar');
  assert.ok(lib.includes('Guardar libreta de vnsite'));
});

test('windows: la página solo puede invocar los puentes desde loopback', () => {
  assert.deepEqual(capability.windows, ['main']);
  assert.deepEqual(capability.remote.urls, ['http://127.0.0.1:*']);
  assert.deepEqual(capability.permissions, [
    'allow-save-file',
    // Spike multimonitor: enumerar pantallas y abarcar/restaurar ventana.
    'allow-list-monitors', 'allow-span-window',
    'allow-fullscreen-one', 'allow-restore-window',
  ]);
  assert.ok(lib.includes('window.vnsiteMonitors'));
  assert.ok(lib.includes('available_monitors'));
});

test('windows: workflow compila en Windows y sube los instaladores', () => {
  assert.ok(workflow.includes('runs-on: windows-latest'));
  assert.ok(workflow.includes('workflow_dispatch'));
  assert.ok(workflow.includes('prepare-sidecar.ps1'));
  assert.ok(workflow.includes('tauri icon ../public/app-icon.svg'));
  assert.ok(workflow.includes('tauri build --bundles nsis,msi'));
  assert.ok(workflow.includes('upload-artifact'));
});
