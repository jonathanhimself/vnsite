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

function handshake(host, port, x224Request) {
  return new Promise((resolve, reject) => {
    const tcp = net.connect({ host, port });
    tcp.setNoDelay(true);
    const timer = setTimeout(() => { tcp.destroy(); reject(new Error('timeout')); }, 15000);
    tcp.once('error', (e) => { clearTimeout(timer); reject(e); });
    tcp.once('connect', () => tcp.write(x224Request));
    tcp.once('data', (confirm) => {
      tcp.removeAllListeners('error');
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
    });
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
