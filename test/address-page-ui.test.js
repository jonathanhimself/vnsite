import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');

// Pedido de Jon (22-12-2026): el botón «Libreta» encima de la columna
// izquierda, no en la barra superior; y «↓ Minimizar» en la página,
// minimizándose sola al abrir una conexión desde ahí.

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

test('la página de libreta se cierra con «↓ Minimizar», sin botón Sesiones', () => {
  assert.ok(html.includes('id="ap-back"'));
  assert.ok(html.includes('↓</span> Minimizar'));
  assert.ok(!html.includes('← Sesiones'));
});

test('al conectar desde la página, la libreta se minimiza automáticamente', () => {
  assert.ok(app.includes('function minimizeAddressPage()'));
  assert.ok(app.includes(
    "connect.addEventListener('click', () => { minimizeAddressPage(); connectEntry(entry); });"),
    'el Conectar de la página minimiza antes de conectar');
  assert.ok(app.includes(
    "if (!$('address-page').hidden) minimizeAddressPage();"),
    'al arrancar la sesión, si la libreta sigue abierta, se minimiza');
  assert.ok(app.includes(
    "$('ap-back').addEventListener('click', minimizeAddressPage);"));
  assert.ok(app.includes(
    "$('address-page-btn').addEventListener('click', openAddressPage);"));
});
