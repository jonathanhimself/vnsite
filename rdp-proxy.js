// Proxy RDCleanPath para el cliente RDP WASM (IronRDP) que corre en el
// navegador. El navegador no puede abrir TCP ni hacer el TLS del servidor
// RDP, así que este proxy: recibe la petición RDCleanPath (DER) por
// WebSocket, abre TCP al destino, reenvía el X.224 Connection Request,
// recoge el Confirm, hace el handshake TLS con el servidor RDP
// (certificado autofirmado típico: se acepta y se devuelve la cadena al
// cliente WASM, que es quien valida/autentica con CredSSP/NLA) y después
// puentea bytes WebSocket <-> TLS. Las credenciales nunca pasan por aquí:
// van cifradas dentro de la sesión RDP entre el navegador y el servidor.
import net from 'node:net';
import tls from 'node:tls';

const VERSION = 3390; // RDCleanPath v1

// --- ASN.1 DER mínimo ---
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const b = [];
  while (n > 0) { b.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | b.length, ...b]);
}
const wrap = (tag, content) => Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
const ctx = (n, content) => wrap(0xa0 + n, content);
function derInt(v) {
  if (v === 0) return wrap(0x02, Buffer.from([0]));
  const b = [];
  while (v > 0) { b.unshift(v & 0xff); v >>= 8; }
  if (b[0] & 0x80) b.unshift(0);
  return wrap(0x02, Buffer.from(b));
}
const derUtf8 = (s) => wrap(0x0c, Buffer.from(s, 'utf8'));
const derOctets = (b) => wrap(0x04, b);

function readTlv(buf, off) {
  const tag = buf[off];
  let p = off + 1;
  let len = buf[p++];
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = (len << 8) | buf[p++];
  }
  return { tag, value: buf.subarray(p, p + len), next: p + len };
}
function children(buf) {
  const out = [];
  let off = 0;
  while (off < buf.length) { const t = readTlv(buf, off); out.push(t); off = t.next; }
  return out;
}
const intValue = (buf) => { let v = 0; for (const b of buf) v = (v << 8) | b; return v; };

export function parseRequest(data) {
  const outer = readTlv(Buffer.from(data), 0);
  if (outer.tag !== 0x30) throw new Error('RDCleanPath: se esperaba SEQUENCE');
  let version = null, destination = null, x224 = null;
  for (const child of children(outer.value)) {
    const n = child.tag & 0x1f;
    const inner = readTlv(child.value, 0);
    if (n === 0) version = intValue(inner.value);
    else if (n === 2) destination = inner.value.toString('utf8');
    else if (n === 6) x224 = Buffer.from(inner.value);
  }
  if (version !== VERSION) throw new Error(`RDCleanPath: versión no soportada ${version}`);
  if (!destination || !x224) throw new Error('RDCleanPath: petición incompleta');
  return { destination, x224 };
}

export function buildResponse(serverAddr, x224Confirm, certChain) {
  const certs = wrap(0x30, Buffer.concat(certChain.map(derOctets)));
  return wrap(0x30, Buffer.concat([
    ctx(0, derInt(VERSION)),
    ctx(6, derOctets(x224Confirm)),
    ctx(7, certs),
    ctx(9, derUtf8(serverAddr)),
  ]));
}

export function buildError(code = 1, httpStatus = 502) {
  const err = wrap(0x30, Buffer.concat([ctx(0, derInt(code)), ctx(1, derInt(httpStatus))]));
  return wrap(0x30, Buffer.concat([ctx(0, derInt(VERSION)), ctx(1, err)]));
}

function parseDestination(dest) {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(dest) || /^(.+?):(\d+)$/.exec(dest) || [null, dest, null];
  const host = m[1];
  const port = m[2] ? Number(m[2]) : 3389;
  if (!/^[A-Za-z0-9._:-]+$/.test(host) || host.length > 253 || !(port >= 1 && port <= 65535)) {
    throw new Error('Destino RDP no válido');
  }
  return { host, port };
}

// Negociación RDP en el X.224 Connection Confirm (MS-RDPBCGR 2.2.1.2):
// tras TPKT (4) y la cabecera X.224 CC (7) puede venir una estructura
// RDP Negotiation Response (tipo 0x02, selectedProtocol) o Negotiation
// Failure (tipo 0x03, failureCode). Códigos de fallo: 1 SSL_REQUIRED,
// 2 SSL_NOT_ALLOWED, 3 SSL_CERT_NOT_ON_SERVER, 4 INCONSISTENT_FLAGS,
// 5 HYBRID_REQUIRED_BY_SERVER, 6 SSL_WITH_USER_AUTH_REQUIRED,
// 7 HYBRID_REQUIRED_BY_CLIENT... (el 5 es «NLA exigido»).
export const NEG_FAILURE_NAMES = {
  1: 'SSL_REQUIRED_BY_SERVER', 2: 'SSL_NOT_ALLOWED_BY_SERVER',
  3: 'SSL_CERT_NOT_ON_SERVER', 4: 'INCONSISTENT_FLAGS',
  5: 'HYBRID_REQUIRED_BY_SERVER', 6: 'SSL_WITH_USER_AUTH_REQUIRED_BY_SERVER',
};
export function parseNegotiation(confirm) {
  const buf = Buffer.from(confirm);
  // TPKT: version(1) reserved(1) length(2); X.224 CC: LI(1) code(1) dst(2) src(2) class(1)
  if (buf.length < 11 || buf[0] !== 3) return null;
  const li = buf[4];
  if (li < 6) return null;
  const off = 4 + 1 + 6; // tras TPKT + LI + cabecera X.224 CC (código, dst, src, clase)
  if (off + 8 > buf.length) return null;
  const type = buf[off];
  const len = buf.readUInt16LE(off + 2);
  const value = buf.readUInt32LE(off + 4);
  if (len !== 8) return null;
  if (type === 0x02) return { kind: 'response', selectedProtocol: value, flags: buf[off + 1] };
  if (type === 0x03) return { kind: 'failure', failureCode: value };
  return null;
}

function handshake(host, port, x224Request) {
  return new Promise((resolve, reject) => {
    const tcp = net.connect({ host, port });
    tcp.setNoDelay(true);
    const timer = setTimeout(() => { tcp.destroy(); reject(new Error('timeout')); }, 15000);
    tcp.once('error', (e) => { clearTimeout(timer); reject(e); });
    tcp.once('connect', () => tcp.write(x224Request));
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4) return;
      const tpktLen = buf.readUInt16BE(2);
      if (buf.length < tpktLen) return; // Confirm fragmentado: esperar entero
      tcp.removeListener('data', onData);
      const confirm = buf.subarray(0, tpktLen);
      const rest = buf.subarray(tpktLen);
      const neg = parseNegotiation(confirm);
      tcp.removeAllListeners('error');
      if (neg && neg.kind === 'failure') {
        // El servidor rechazó la negociación (p. ej. exige NLA) y cierra.
        // No hay TLS que hacer: se devuelve el Confirm tal cual al cliente
        // WASM para que produzca su error de negociación («negotiation
        // failure: ...») y la UI lo explique. Antes se intentaba el TLS
        // igualmente, el servidor reseteaba (ECONNRESET) y el usuario solo
        // veía un genérico «no se pudo conectar», como si el PC estuviera
        // apagado.
        clearTimeout(timer);
        tcp.destroy();
        resolve({ confirm: Buffer.from(confirm), chain: [], sock: null, negotiationFailure: neg.failureCode });
        return;
      }
      if (neg && neg.kind === 'response' && neg.selectedProtocol === 0) {
        // PROTOCOL_RDP: seguridad estándar RDP, sin TLS. Puente TCP directo.
        clearTimeout(timer);
        if (rest.length) tcp.unshift(rest);
        resolve({ confirm: Buffer.from(confirm), chain: [], sock: tcp });
        return;
      }
      const sock = tls.connect({ socket: tcp, servername: host, rejectUnauthorized: false }, () => {
        clearTimeout(timer);
        const chain = [];
        const seen = new Set();
        let cert = sock.getPeerCertificate(true);
        while (cert && cert.raw && !seen.has(cert.fingerprint256)) {
          seen.add(cert.fingerprint256);
          chain.push(Buffer.from(cert.raw));
          cert = cert.issuerCertificate === cert ? null : cert.issuerCertificate;
        }
        resolve({ confirm: Buffer.from(confirm), chain, sock });
      });
      sock.once('error', (e) => { clearTimeout(timer); reject(e); });
    };
    tcp.on('data', onData);
  });
}

export function handleRdpConnection(ws) {
  ws.once('message', async (data) => {
    let sock = null;
    try {
      const { destination, x224 } = parseRequest(data);
      const { host, port } = parseDestination(destination);
      console.log(`[vnsite] RDP -> ${host}:${port}`);
      const r = await handshake(host, port, x224);
      sock = r.sock;
      ws.send(buildResponse(`${host}:${port}`, r.confirm, r.chain));
      if (!sock) {
        // Negociación rechazada: el Confirm ya va en la respuesta RDCleanPath
        // para que el cliente WASM genere su error. Dejamos el WebSocket
        // abierto un momento para que lo procese y cierre él; si no, cerramos.
        console.log(`[vnsite] RDP negociación rechazada por ${host}:${port}: `
          + `código ${r.negotiationFailure} (${NEG_FAILURE_NAMES[r.negotiationFailure] || 'desconocido'})`);
        setTimeout(() => { try { ws.close(); } catch {} }, 10000).unref?.();
        return;
      }
      sock.on('data', (d) => { if (ws.readyState === ws.OPEN) ws.send(d); });
      ws.on('message', (d) => { if (!sock.destroyed) sock.write(d); });
      const close = () => { try { ws.close(); } catch {} sock.destroy(); };
      sock.on('close', close);
      sock.on('error', close);
      ws.on('close', close);
      ws.on('error', close);
    } catch (err) {
      console.log(`[vnsite] RDP error: ${err.message}`);
      try { ws.send(buildError(1, 502)); } catch {}
      try { ws.close(); } catch {}
      if (sock) sock.destroy();
    }
  });
}
