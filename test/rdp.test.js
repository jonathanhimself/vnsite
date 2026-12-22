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
