import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNegotiation, NEG_FAILURE_NAMES } from '../rdp-proxy.js';

// Bytes reales capturados el 2026-12-22 negociando contra un servidor RDP real.
test('parseNegotiation: destino que exige NLA (fallo 5 HYBRID_REQUIRED)', () => {
  // Pedido PROTOCOL_SSL (sin credenciales): el servidor responde
  // Negotiation Failure código 5 y cierra. El proxy NO debe intentar TLS
  // (antes: ECONNRESET y error genérico tipo PC apagado).
  const confirm = Buffer.from('030000130ed000001234000300080005000000', 'hex');
  assert.deepEqual(parseNegotiation(confirm), { kind: 'failure', failureCode: 5 });
  assert.equal(NEG_FAILURE_NAMES[5], 'HYBRID_REQUIRED_BY_SERVER');
});

test('parseNegotiation: respuesta con protocolo seleccionado', () => {
  // Pedido PROTOCOL_SSL|HYBRID: selecciona HYBRID (2).
  const hybrid = Buffer.from('030000130ed00000123400021f080002000000', 'hex');
  assert.equal(parseNegotiation(hybrid).kind, 'response');
  assert.equal(parseNegotiation(hybrid).selectedProtocol, 2);
  // PROTOCOL_SSL (1) y PROTOCOL_RDP (0, sin TLS) construidos igual.
  for (const proto of [0, 1]) {
    const b = Buffer.from('030000130ed000001234000200080000000000', 'hex');
    b.writeUInt32LE(proto, b.length - 4);
    assert.equal(parseNegotiation(b).selectedProtocol, proto);
  }
});

test('parseNegotiation: sin estructura de negociación devuelve null', () => {
  assert.equal(parseNegotiation(Buffer.from('0300000b06d00000123400', 'hex')), null);
  assert.equal(parseNegotiation(Buffer.alloc(0)), null);
  assert.equal(parseNegotiation(Buffer.from('hola')), null);
});
