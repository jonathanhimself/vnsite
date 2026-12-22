import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');

// Pedido de Jon (22-12-2026): en la .deb, bajo el texto central de
// bienvenida, una flecha con el degradado azul de la V en vaivén lento
// hacia la palabra «Ayuda» estilizada; al clicar, cuadro centrado dentro
// de la app con el manual animado en HTML y botón «Cerrar ayuda» arriba.

test('la flecha de Ayuda va bajo el texto de bienvenida, oculta por defecto', () => {
  const intro = html.indexOf('class="intro-text"');
  const btn = html.indexOf('id="help-btn"');
  assert.ok(intro > -1 && btn > intro, 'el botón va dentro de la bienvenida');
  assert.ok(/id="help-btn"[^>]*hidden/.test(html),
    'oculto hasta saber que es la app de escritorio');
  assert.ok(html.includes('class="help-arrow"'));
  assert.ok(html.includes('class="help-word">Ayuda</span>'));
  assert.ok(html.includes('help-arrow-grad'), 'degradado azul como la V');
});

test('la flecha se balancea suave y respeta movimiento reducido', () => {
  assert.ok(css.includes('@keyframes help-arrow-sway'));
  assert.ok(/\.help-arrow \{[^}]*animation: help-arrow-sway/.test(css));
  assert.ok(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\.help-arrow/.test(css));
  assert.ok(/#help-btn \{[^}]*pointer-events: auto/.test(css),
    'la bienvenida tiene pointer-events none: el botón debe reactivarlos');
});

test('solo la app de escritorio muestra la Ayuda', () => {
  assert.ok(app.includes("$('help-btn').hidden = !singleUser"),
    'en la webapp no aparece: su manual será otra entrega');
});

test('al clicar se abre el cuadro centrado con el manual y Cerrar ayuda', () => {
  assert.ok(html.includes('id="help-dialog"'));
  assert.ok(html.includes('id="help-close">Cerrar ayuda</button>'));
  assert.ok(html.includes('id="help-frame"'));
  assert.ok(app.includes("frame.src = '/ayuda.html'"));
  assert.ok(app.includes("$('help-dialog').showModal()"));
  assert.ok(app.includes("$('help-close').addEventListener('click'"));
  assert.ok(/#help-dialog\[open\] \{[^}]*display: flex/.test(css));
  assert.ok(/#help-frame \{[^}]*flex: 1/.test(css), 'scroll interno del manual');
});

test('el manual va empaquetado y es autocontenido, sin red', () => {
  const manual = fs.readFileSync(path.join(root, 'public/ayuda.html'), 'utf8');
  assert.ok(manual.length > 50000, 'manual completo, no una página vacía');
  assert.ok(manual.includes('Bienvenida'));
  assert.ok(!/src="https?:\/\//.test(manual), 'sin recursos externos');
  assert.ok(!manual.includes('assets/'), 'SVG incrustados, no archivos sueltos');
});
