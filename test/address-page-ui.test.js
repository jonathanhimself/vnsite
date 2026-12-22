import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');

// Pedidos de Jon (22-12-2026): el botón «Libreta» encima de la columna
// izquierda, no en la barra superior. La libreta se despliega como panel
// deslizante desde esa columna hasta unos dos tercios de la pantalla (no
// página completa), se cierra con «Cerrar libreta» y sola al abrir una
// conexión desde ahí.

test('el botón Libreta está sobre la columna izquierda, no en la barra superior', () => {
  const toolbar = html.slice(html.indexOf('<header id="toolbar">'),
    html.indexOf('</header>'));
  assert.ok(!toolbar.includes('address-page-btn'),
    'la barra superior no debe llevar el botón Libreta');
  const aside = html.slice(html.indexOf('<aside id="address-book"'),
    html.indexOf('id="ab-search"'));
  assert.ok(aside.includes('id="address-page-btn"'),
    'el botón debe estar en la cabecera de la columna, sobre el buscador');
  assert.ok(aside.includes('Libreta'));
  assert.ok(!aside.includes('<h2>Libreta</h2>'),
    'el título deja de ser texto y pasa a ser el botón');
});

test('la libreta es un panel deslizante de dos tercios, no página completa', () => {
  // El panel vive dentro del workspace, sobre el área de sesiones.
  const workspace = html.slice(html.indexOf('<div id="workspace">'),
    html.indexOf('<div id="login-overlay">'));
  assert.ok(workspace.includes('<section id="address-page"'),
    'el panel debe estar dentro del workspace');
  assert.ok(workspace.includes('id="address-page-scrim"'),
    'debe haber velo sobre la sesión visible');
  // Crece desde el ancho de la columna (258px) hasta dos tercios.
  assert.ok(css.includes('#address-page {'));
  assert.ok(css.includes('width: 258px'),
    'el panel arranca con el ancho de la columna izquierda');
  assert.ok(css.includes('#address-page.open { width: min(66.666vw, 1100px); }'),
    'abierto ocupa unos dos tercios de la pantalla, no hasta el borde');
  assert.ok(css.includes('transition: width'),
    'la apertura desliza con animación');
  assert.ok(css.includes('position: absolute'),
    'el panel se superpone a las sesiones, no las sustituye');
  assert.ok(!app.includes("$('workspace').hidden = true"),
    'abrir la libreta ya no oculta el workspace');
});

test('se cierra con «Cerrar libreta», sin Minimizar ni Sesiones', () => {
  assert.ok(html.includes('id="ap-back"'));
  assert.ok(html.includes('Cerrar libreta'));
  assert.ok(!html.includes('Minimizar'));
  assert.ok(!html.includes('← Sesiones'));
  assert.ok(app.includes("$('ap-back').addEventListener('click', closeAddressPage);"));
  assert.ok(app.includes("$('address-page-scrim').addEventListener('click', closeAddressPage);"),
    'pulsar fuera, en el tercio visible, también cierra');
  assert.ok(app.includes("e.key !== 'Escape'"),
    'Esc cierra el panel');
  assert.ok(app.includes("document.querySelector('dialog[open]')"),
    'Esc no cierra el panel si hay un diálogo abierto');
});

test('al conectar desde la libreta, el panel se cierra automáticamente', () => {
  assert.ok(app.includes('function closeAddressPage()'));
  assert.ok(app.includes(
    "connect.addEventListener('click', () => { closeAddressPage(); connectEntry(entry); });"),
    'el Conectar de la libreta cierra el panel antes de conectar');
  assert.ok(app.includes(
    "if (!$('address-page').hidden) closeAddressPage();"),
    'al arrancar la sesión, si la libreta sigue abierta, se cierra');
  assert.ok(app.includes(
    "$('address-page-btn').addEventListener('click', openAddressPage);"));
});
