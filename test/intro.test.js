import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');

// Pedido de Jon (22-12-2026): animación de intro al conectarse en la webapp
// y al abrir la .deb; después aparece el texto blanco de debajo. Título:
// webapp «Cliente VNC/RDP/SSH en el navegador», .deb «Cliente VNC/RDP/SSH».

test('la bienvenida usa el logo animado de intro', () => {
  assert.ok(html.includes('id="intro-logo"'));
  assert.ok(html.includes('src="/vnsite-intro-dark.svg"'));
  for (const f of ['vnsite-intro-dark.svg', 'vnsite-intro-light.svg',
    'vnsite-intro-auto.svg']) {
    assert.ok(fs.existsSync(path.join(root, 'public', f)), `falta ${f}`);
  }
});

test('el texto de bienvenida aparece después de la animación', () => {
  assert.ok(html.includes('class="intro-text"'));
  assert.ok(css.includes('@keyframes intro-text-in'));
  assert.ok(/\.intro-text \{[^}]*animation: intro-text-in/.test(css));
  assert.ok(css.includes('prefers-reduced-motion'),
    'con movimiento reducido el texto se ve sin esperar');
});

test('la intro se reproduce al entrar y el título depende del modo', () => {
  assert.ok(app.includes('playIntro(singleUser)'),
    'onLoggedIn debe lanzar la intro');
  assert.ok(app.includes("'Cliente VNC/RDP/SSH en el navegador'"));
  assert.ok(app.includes("? 'Cliente VNC/RDP/SSH'"),
    'en la .deb el título no menciona el navegador');
  assert.ok(app.includes("'/vnsite-intro-dark.svg?play='"),
    'recargar el SVG reinicia la animación');
});
