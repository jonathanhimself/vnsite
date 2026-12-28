import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');

// Pedido de Jon (22-12-2026): bajo el texto central de bienvenida, Ayuda
// con manual animado en cuadro centrado y botón «Cerrar ayuda» arriba,
// en escritorio y webapp, cada una con su manual.
// Ajuste 28-12-2026: texto bajo la animación más pequeño y Ayuda austera,
// como el texto de arriba pero en azul, con el interrogante clásico,
// sin flecha llamativa.

test('el enlace de Ayuda va bajo el texto de bienvenida, oculto por defecto', () => {
  const intro = html.indexOf('class="intro-text"');
  const btn = html.indexOf('id="help-btn"');
  assert.ok(intro > -1 && btn > intro, 'el botón va dentro de la bienvenida');
  assert.ok(/id="help-btn"[^>]*hidden/.test(html),
    'oculto hasta entrar y saber el modo');
  assert.ok(html.includes('class="help-icon"'), 'interrogante clásico en círculo');
  assert.ok(html.includes('class="help-word">Ayuda</span>'));
  assert.ok(!html.includes('help-arrow'), 'sin flecha llamativa');
});

test('Ayuda austera en azul y texto de bienvenida más pequeño', () => {
  assert.ok(!css.includes('help-arrow'), 'sin flecha ni vaivén');
  assert.ok(/#help-btn \{[^}]*color: #7fb0ff/.test(css), 'azul discreto');
  assert.ok(/\.help-word \{[^}]*font-size: 13\.5px/.test(css),
    'como el texto de arriba, no titular');
  assert.ok(/#placeholder h1 \{[^}]*font-size: 21px/.test(css));
  assert.ok(/#placeholder p \{[^}]*font-size: 13\.5px/.test(css));
  assert.ok(/#help-btn \{[^}]*pointer-events: auto/.test(css),
    'la bienvenida tiene pointer-events none: el botón debe reactivarlos');
});

test('la Ayuda se muestra en escritorio y en webapp, cada una con su manual', () => {
  assert.ok(app.includes('helpSingleUser = !!singleUser'));
  assert.ok(app.includes("$('help-btn').hidden = false"),
    'visible tras entrar en ambos modos');
  assert.ok(app.includes("helpSingleUser ? '/ayuda.html' : '/ayuda-web.html'"),
    'escritorio sin usuarios y webapp con gestión de usuarios, sin mezclarse');
});

test('al clicar se abre el cuadro centrado con el manual y Cerrar ayuda', () => {
  assert.ok(html.includes('id="help-dialog"'));
  assert.ok(html.includes('id="help-close">Cerrar ayuda</button>'));
  assert.ok(html.includes('id="help-frame"'));
  assert.ok(app.includes("'/ayuda.html'"));
  assert.ok(app.includes("'/ayuda-web.html'"));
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

test('el manual webapp va empaquetado, autocontenido y con usuarios', () => {
  const manual = fs.readFileSync(path.join(root, 'public/ayuda-web.html'), 'utf8');
  assert.ok(manual.length > 50000, 'manual completo, no una página vacía');
  assert.ok(manual.includes('Gestión de usuarios'));
  assert.ok(manual.includes('Cliente VNC/RDP/SSH en el navegador'));
  assert.ok(!/src="https?:\/\//.test(manual), 'sin recursos externos');
  assert.ok(!manual.includes('assets/'), 'SVG incrustados, no archivos sueltos');
  const appManual = fs.readFileSync(path.join(root, 'public/ayuda.html'), 'utf8');
  assert.ok(!appManual.includes('Gestión de usuarios'),
    'el manual de la .deb sigue sin gestión de usuarios');
});
