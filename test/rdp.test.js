import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rdpAuthMode, describeRdpError } from '../public/rdp.js';

test('rdpAuthMode: con usuario y contraseña usa CredSSP/NLA', () => {
  assert.deepEqual(rdpAuthMode('jon', 'secreta'),
    { mode: 'credssp', enableCredssp: true });
});

test('rdpAuthMode: sin usuario o sin contraseña va a la pantalla de logon', () => {
  for (const [u, p] of [['', ''], ['jon', ''], ['', 'secreta'], ['  ', 'x'],
    [null, null], [undefined, 'x'], ['jon', undefined]]) {
    assert.deepEqual(rdpAuthMode(u, p),
      { mode: 'logon-screen', enableCredssp: false }, `${u}/${p}`);
  }
});

const ctx = { host: '10.0.0.5', port: 3389 };

test('describeRdpError: NLA exigido no parece PC offline', () => {
  const msg = describeRdpError(
    new Error('negotiation failure: server requires Enhanced RDP Security with CredSSP'),
    { ...ctx, hasCredentials: false });
  assert.match(msg, /exige autenticación previa \(NLA\/CredSSP\)/);
  assert.match(msg, /informa usuario y contraseña/);
  assert.doesNotMatch(msg, /encendido|inalcanzable/i);
});

test('describeRdpError: credenciales rechazadas', () => {
  const msg = describeRdpError(new Error('CredSSP server returned an error status'),
    { ...ctx, hasCredentials: true });
  assert.match(msg, /Autenticación rechazada/);
  const sinCred = describeRdpError(new Error('access denied'),
    { ...ctx, hasCredentials: false });
  assert.match(sinCred, /rechazó la conexión sin credenciales/);
});

test('describeRdpError: destino inalcanzable', () => {
  for (const e of ['connection refused', 'WebSocket Closed: code: 1006',
    'bad gateway', 'operation timed out']) {
    assert.match(describeRdpError(new Error(e), ctx), /No se pudo alcanzar 10\.0\.0\.5:3389/, e);
  }
});

test('describeRdpError: TLS y genérico conservan el detalle', () => {
  assert.match(describeRdpError(new Error('TLS handshake failed'), ctx), /Error de TLS/);
  assert.match(describeRdpError(new Error('boom raro'), ctx),
    /No se pudo conectar por RDP a 10\.0\.0\.5:3389\. \(boom raro\)/);
  assert.match(describeRdpError(null, ctx), /No se pudo conectar por RDP/);
});

import { classifyRdpError, shouldPromptRdpCredentials, splitRdpUsername } from '../public/rdp.js';

test('flujo Remmina: sin credenciales + NLA → pedir credenciales', () => {
  const err = new Error('negotiation failure: HYBRID_REQUIRED_BY_SERVER');
  assert.equal(classifyRdpError(err), 'nla-required');
  assert.equal(shouldPromptRdpCredentials({ mode: 'logon-screen', err }), true);
  assert.equal(shouldPromptRdpCredentials(
    { mode: 'logon-screen', err: new Error('access denied') }), true);
});

test('flujo Remmina: no pedir si ya hay credenciales, ya se pidió o es inalcanzable', () => {
  const nla = new Error('negotiation failure');
  assert.equal(shouldPromptRdpCredentials({ mode: 'credssp', err: nla }), false);
  assert.equal(shouldPromptRdpCredentials(
    { mode: 'logon-screen', err: nla, alreadyPrompted: true }), false);
  assert.equal(shouldPromptRdpCredentials(
    { mode: 'logon-screen', err: new Error('connection refused') }), false);
  assert.equal(classifyRdpError(new Error('TLS handshake failed')), 'tls');
  assert.equal(classifyRdpError(new Error('boom')), 'other');
});

test('splitRdpUsername: DOMINIO\\usuario y dominio aparte', () => {
  assert.deepEqual(splitRdpUsername('FESTINA\\jon', ''),
    { username: 'jon', domain: 'FESTINA' });
  assert.deepEqual(splitRdpUsername('jon', 'FESTINA'),
    { username: 'jon', domain: 'FESTINA' });
  assert.deepEqual(splitRdpUsername(' administrador ', ''),
    { username: 'administrador', domain: '' });
});

// Caso real 2026-12-22 contra 10.5.10.10: el proxy devolvió el Confirm con
// Negotiation Failure código 5 (bytes 030000130ed000121234000300080005000000
// capturados desde staging) y el WASM lanzó un IronError sin .message:
// kind()===6 (NegotiationFailure) y detalle en backtrace(). Con el código
// anterior eso era «[object Object]», error genérico y sin diálogo.
test('IronError real del WASM: kind 6 dispara diálogo de credenciales', () => {
  const iron = { kind: () => 6, backtrace: () => 'negotiation failure: HYBRID_REQUIRED_BY_SERVER\n  at ...' };
  assert.equal(classifyRdpError(iron), 'nla-required');
  assert.equal(shouldPromptRdpCredentials({ mode: 'logon-screen', err: iron }), true);
  const msg = describeRdpError(iron, { host: '10.5.10.10', port: 3389, hasCredentials: false });
  assert.match(msg, /exige autenticación previa \(NLA\/CredSSP\)/);
  assert.doesNotMatch(msg, /object Object|No se pudo conectar por RDP/);
});

test('IronError: kinds de auth/proxy y objeto sin detalle', () => {
  for (const k of [1, 2, 3]) assert.equal(classifyRdpError({ kind: () => k }), 'auth');
  assert.equal(classifyRdpError({ kind: () => 5 }), 'unreachable');
  assert.equal(shouldPromptRdpCredentials(
    { mode: 'logon-screen', err: { kind: () => 2 } }), true);
  assert.doesNotMatch(describeRdpError({ kind: () => 0 }, ctx), /object Object/);
});

test('splitRdpUsername: cuenta local .\\usuario y UPN', () => {
  assert.deepEqual(splitRdpUsername('.\\administrator', ''),
    { username: 'administrator', domain: '' });
  assert.deepEqual(splitRdpUsername('administrator', '.'),
    { username: 'administrator', domain: '' });
  // UPN intacto y sin dominio, como lo presenta mstsc a CredSSP.
  assert.deepEqual(splitRdpUsername('jon@festina.com', ''),
    { username: 'jon@festina.com', domain: '' });
});

// Matriz exacta de qué usuario/dominio llegan a IronRDP en cada formato,
// para descartar regresiones del parseo (caso 2026-12-22, 10.1.15.23).
test('splitRdpUsername: matriz completa sin regresión', () => {
  assert.deepEqual(splitRdpUsername('administrator', ''),
    { username: 'administrator', domain: '' });
  assert.deepEqual(splitRdpUsername('administrador', ''),
    { username: 'administrador', domain: '' });
  assert.deepEqual(splitRdpUsername('.\\administrator', ''),
    { username: 'administrator', domain: '' });
  assert.deepEqual(splitRdpUsername('FESTINA\\jon', ''),
    { username: 'jon', domain: 'FESTINA' });
  assert.deepEqual(splitRdpUsername('jon@festina.com', ''),
    { username: 'jon@festina.com', domain: '' });
  assert.deepEqual(splitRdpUsername('jon', 'FESTINA'),
    { username: 'jon', domain: 'FESTINA' });
});

// Caso real 2026-12-22 contra 10.1.15.23: STATUS_LOGON_FAILURE 0xc000006d
// es usuario/contraseña incorrectos, no bloqueo (0xc0000234) ni caducidad.
test('describeRdpError: NTSTATUS de CredSSP explicado', () => {
  const ctx = { host: '10.1.15.23', port: 3389, hasCredentials: true };
  const logon = new Error('CredSSP InvalidToken: STATUS_LOGON_FAILURE [0xc000006d]');
  assert.match(describeRdpError(logon, ctx), /no son correctos/);
  assert.match(describeRdpError(logon, ctx), /no es un bloqueo/);
  assert.match(describeRdpError(new Error('error [0xc0000234]'), ctx), /bloqueada/);
  assert.match(describeRdpError(new Error('error [0xc0000071]'), ctx), /caducado/);
});

test('selects oscuros para WebKitGTK: color-scheme y apariencia propia', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /color-scheme:\s*dark/);
  assert.match(css, /select\s*\{[^}]*appearance:\s*none/);
  assert.match(css, /select option\s*\{[^}]*background-color:\s*#141c29/);
});

// Caso real 2026-12-22 en el .deb: RDP a un PC nuevo sin credenciales
// arriba, diálogo, usuario+contraseña y Enter en el campo contraseña →
// la pestaña se cerraba en silencio y volvía a «Sin conexión», como si
// cancelara. Causa: en un <form method="dialog">, Enter activa el primer
// botón submit del formulario («default button»); Cancelar iba primero y
// era submit, así que Enter = Cancelar. En el PC que «ya funcionaba» Jon
// había hecho clic en Conectar. Arreglo: Cancelar type=button con cierre
// explícito y Conectar/Enviar como único submit, para que Enter conecte.
test('diálogos de credenciales: Enter conecta, no cancela', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  for (const [formId, cancelId, okId] of [
    ['rdp-credentials-form', 'rdp-cred-cancel', 'rdp-cred-submit'],
    ['credentials-form', 'cred-cancel', 'cred-submit'],
  ]) {
    const form = html.match(new RegExp(`<form method="dialog" id="${formId}">[\\s\\S]*?</form>`));
    assert.ok(form, `formulario ${formId}`);
    const buttons = [...form[0].matchAll(/<button([^>]*)>/g)].map((m) => m[1]);
    const submits = buttons.filter((a) => !/type="button"/.test(a));
    // Único submit: el de confirmar (value=ok). Enter lo activa a él.
    assert.equal(submits.length, 1, `${formId}: submits ${submits}`);
    assert.match(submits[0], new RegExp(`id="${okId}"`));
    assert.match(submits[0], /value="ok"/);
    // Cancelar es type=button: nunca es el default button.
    const cancel = buttons.find((a) => a.includes(`id="${cancelId}"`));
    assert.ok(cancel && /type="button"/.test(cancel), `${formId}: cancelar`);
    // Y su clic cierra con returnValue cancel explícito.
    assert.match(app, new RegExp(`\\$\\('${cancelId}'\\).*close\\('cancel'\\)`, 's'));
  }
  // returnValue se resetea antes de abrir: un Esc no hereda el «ok» anterior.
  // 2 diálogos de credenciales + el diálogo del spike multimonitor.
  assert.equal((app.match(/returnValue = 'cancel';/g) || []).length, 3);
});
