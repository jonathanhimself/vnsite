// TightVNC file-transfer client (protocol extensions 3.7t/3.8t).
// Opens a second RFB connection to the same server, negotiates the Tight
// security type, checks the interaction capabilities for the FT messages
// (FTC_LSRQ etc.) and speaks them. Servers without those capabilities
// (non-TightVNC, or FT disabled) report supported:false.
import net from 'node:net';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const FT = { listReq: 130, downloadReq: 131, uploadReq: 132, uploadData: 133, downloadCancel: 134, uploadFailed: 135, createDir: 136 };
const FT_SRV = { listData: 130, downloadData: 131, uploadCancel: 132, downloadFailed: 133 };

function vncDesKey(password) {
  const key = Buffer.alloc(8);
  Buffer.from(password.slice(0, 8), 'latin1').copy(key);
  for (let i = 0; i < 8; i++) {
    let b = key[i];
    b = ((b & 0x55) << 1) | ((b & 0xaa) >> 1);
    b = ((b & 0x33) << 2) | ((b & 0xcc) >> 2);
    b = ((b & 0x0f) << 4) | ((b & 0xf0) >> 4);
    key[i] = b;
  }
  return key;
}

class Reader {
  constructor(sock) {
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.pump(); });
  }
  pump() {
    while (this.waiters.length && this.buf.length >= this.waiters[0].n) {
      const w = this.waiters.shift();
      const out = this.buf.subarray(0, w.n);
      this.buf = this.buf.subarray(w.n);
      w.resolve(out);
    }
  }
  read(n) {
    return new Promise((resolve) => { this.waiters.push({ n, resolve }); this.pump(); });
  }
  async u8() { return (await this.read(1))[0]; }
  async u16() { return (await this.read(2)).readUInt16BE(0); }
  async u32() { return (await this.read(4)).readUInt32BE(0); }
}

export async function ftConnect({ host, port, password }) {
  const sock = net.connect({ host, port });
  sock.setNoDelay(true);
  const reader = new Reader(sock);
  const fail = (msg) => { sock.destroy(); throw new Error(msg); };
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', reject);
    setTimeout(() => reject(new Error('timeout')), 8000);
  }).catch((e) => fail(`No se pudo conectar: ${e.message}`));

  const banner = (await reader.read(12)).toString('latin1');
  if (!banner.startsWith('RFB ')) fail('El servidor no habla RFB');
  sock.write('RFB 003.008\n');

  const nTypes = await reader.u8();
  if (nTypes === 0) fail('El servidor rechazó la conexión');
  const types = [...(await reader.read(nTypes))];
  if (!types.includes(16)) { sock.destroy(); return { supported: false, reason: 'El servidor no ofrece las extensiones TightVNC' }; }
  sock.write(Buffer.from([16]));

  // Tunneling caps
  const nTunnels = await reader.u32();
  if (nTunnels > 0) {
    await reader.read(nTunnels * 16);
    const b = Buffer.alloc(4); b.writeUInt32BE(0); sock.write(b);
  }
  // Auth caps
  const nAuth = await reader.u32();
  let authCode = null;
  for (let i = 0; i < nAuth; i++) {
    const cap = await reader.read(16);
    const sig = cap.subarray(4).toString('latin1');
    if (sig === 'STDVVNCAUTH_') authCode = cap.readUInt32BE(0);
    if (sig === 'STDVNOAUTH__' && authCode === null) authCode = cap.readUInt32BE(0);
  }
  if (nAuth > 0) {
    if (authCode === null) fail('Sin método de autenticación compatible');
    const b = Buffer.alloc(4); b.writeUInt32BE(authCode); sock.write(b);
    if (authCode === 2) {
      const challenge = await reader.read(16);
      const cipher = crypto.createCipheriv('des-ecb', vncDesKey(password || ''), null);
      cipher.setAutoPadding(false);
      sock.write(Buffer.concat([cipher.update(challenge), cipher.final()]));
    }
  }
  const result = await reader.u32();
  if (result !== 0) fail('Autenticación VNC rechazada (¿contraseña?)');

  sock.write(Buffer.from([1])); // shared
  const init = await reader.read(24);
  const nameLen = init.readUInt32BE(20);
  await reader.read(nameLen);

  // Interaction capabilities
  const capsHead = await reader.read(8);
  const nServer = capsHead.readUInt16BE(0);
  const nClient = capsHead.readUInt16BE(2);
  const nEnc = capsHead.readUInt16BE(4);
  const sigs = new Set();
  for (let i = 0; i < nServer + nClient + nEnc; i++) {
    const cap = await reader.read(16);
    sigs.add(cap.subarray(4).toString('latin1'));
  }
  if (!sigs.has('TGHTFTC_LSRQ')) {
    sock.destroy();
    return { supported: false, reason: 'El servidor no anuncia transferencia de archivos TightVNC' };
  }
  return { supported: true, sock, reader };
}

function pathBuf(p) { return Buffer.from(p, 'latin1'); }

export async function ftList(conn, dir) {
  const { sock, reader } = conn;
  const name = pathBuf(dir || '');
  const head = Buffer.alloc(4);
  head[0] = FT.listReq; head[1] = 0; head.writeUInt16BE(name.length, 2);
  sock.write(Buffer.concat([head, name]));
  for (;;) {
    const type = await reader.u8();
    if (type === FT_SRV.listData) {
      const flags = await reader.u8();
      const numFiles = await reader.u16();
      const dataSize = await reader.u16();
      const compressedSize = await reader.u16();
      if (flags & 0x80) return { error: 'El servidor no pudo listar esa carpeta' };
      const sizes = await reader.read(numFiles * 8);
      let namesRaw = await reader.read(compressedSize);
      if (compressedSize !== dataSize) {
        try { namesRaw = zlib.inflateSync(namesRaw); } catch { /* keep raw */ }
      }
      const names = namesRaw.toString('latin1').split('\0').filter(Boolean);
      const entries = [];
      for (let i = 0; i < numFiles; i++) {
        const size = sizes.readUInt32BE(i * 8);
        const mtime = sizes.readUInt32BE(i * 8 + 4);
        const rawName = names[i] || '';
        const isDir = rawName.endsWith('/') || rawName.endsWith('\\');
        entries.push({
          name: rawName.replace(/[/\\]+$/, ''),
          dir: isDir,
          size,
          mtime: mtime ? new Date(mtime * 1000).toISOString() : null,
        });
      }
      return { entries };
    }
    if (type === 2) continue; // bell
    throw new Error(`Mensaje inesperado del servidor (${type})`);
  }
}

export async function ftDownload(conn, filePath) {
  const { sock, reader } = conn;
  const name = pathBuf(filePath);
  const head = Buffer.alloc(8);
  head[0] = FT.downloadReq; head[1] = 0; head.writeUInt16BE(name.length, 2); head.writeUInt32BE(0, 4);
  sock.write(Buffer.concat([head, name]));
  const chunks = [];
  for (;;) {
    const type = await reader.u8();
    if (type === FT_SRV.downloadData) {
      await reader.u8(); // compress level
      const realSize = await reader.u16();
      const compressedSize = await reader.u16();
      if (realSize === 0 && compressedSize === 0) {
        await reader.read(4); // modTime, end of file
        return Buffer.concat(chunks);
      }
      let data = await reader.read(compressedSize);
      if (compressedSize !== realSize) {
        try { data = zlib.inflateSync(data); } catch { /* keep raw */ }
      }
      chunks.push(data);
    } else if (type === FT_SRV.downloadFailed) {
      await reader.u8();
      const len = await reader.u16();
      const reason = (await reader.read(len)).toString('latin1');
      throw new Error(reason || 'Descarga rechazada por el servidor');
    } else if (type === 2) {
      continue;
    } else {
      throw new Error(`Mensaje inesperado del servidor (${type})`);
    }
  }
}

export async function ftUpload(conn, filePath, data) {
  const { sock, reader } = conn;
  const name = pathBuf(filePath);
  const head = Buffer.alloc(8);
  head[0] = FT.uploadReq; head[1] = 0; head.writeUInt16BE(name.length, 2); head.writeUInt32BE(0, 4);
  sock.write(Buffer.concat([head, name]));
  const BLOCK = 8192;
  for (let off = 0; off < data.length; off += BLOCK) {
    const chunk = data.subarray(off, off + BLOCK);
    const h = Buffer.alloc(6);
    h[0] = FT.uploadData; h[1] = 0;
    h.writeUInt16BE(chunk.length, 2); h.writeUInt16BE(chunk.length, 4);
    sock.write(Buffer.concat([h, chunk]));
  }
  const end = Buffer.alloc(10);
  end[0] = FT.uploadData; end[1] = 0;
  end.writeUInt16BE(0, 2); end.writeUInt16BE(0, 4);
  end.writeUInt32BE(Math.floor(Date.now() / 1000), 6);
  sock.write(end);
  // Give the server a moment to complain (uploadCancel) before closing.
  const cancel = await Promise.race([
    (async () => {
      const type = await reader.u8();
      if (type === FT_SRV.uploadCancel) {
        await reader.u8();
        const len = await reader.u16();
        return (await reader.read(len)).toString('latin1');
      }
      return null;
    })(),
    new Promise((r) => setTimeout(() => r(null), 600)),
  ]);
  if (cancel) throw new Error(cancel);
}
