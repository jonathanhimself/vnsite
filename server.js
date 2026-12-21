import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { ftConnect, ftList, ftDownload, ftUpload } from './ft.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 6080);
const HOST = process.env.HOST || '0.0.0.0';
const AUTH_USER = process.env.VNSITE_USER || '';
const AUTH_PASS = process.env.VNSITE_PASSWORD || '';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function authorized(req) {
  if (!AUTH_USER && !AUTH_PASS) return true;
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  const [user, ...rest] = Buffer.from(header.slice(6), 'base64').toString().split(':');
  const pass = rest.join(':');
  const a = Buffer.from(`${user}:${pass}`);
  const b = Buffer.from(`${AUTH_USER}:${AUTH_PASS}`);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendFile(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(data);
  });
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > limit) { reject(new Error('Archivo demasiado grande')); req.destroy(); return; }
      chunks.push(d);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handleFt(req, res, url) {
  const host = (url.searchParams.get('host') || '').trim();
  const port = Number(url.searchParams.get('port') || 5900);
  const password = req.headers['x-vnc-password'] || '';
  if (!/^[A-Za-z0-9._-]+$/.test(host) || !Number.isInteger(port)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Destino no válido' }));
    return;
  }
  let conn;
  try {
    conn = await ftConnect({ host, port, password });
    if (!conn.supported) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ supported: false, reason: conn.reason }));
      return;
    }
    if (url.pathname === '/api/ft/list') {
      const out = await ftList(conn, url.searchParams.get('path') || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ supported: true, ...out }));
    } else if (url.pathname === '/api/ft/download') {
      const p = url.searchParams.get('path') || '';
      const data = await ftDownload(conn, p);
      const name = p.split(/[\\/]/).pop() || 'archivo';
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${name.replace(/"/g, '')}"`,
        'Content-Length': data.length,
      });
      res.end(data);
    } else if (url.pathname === '/api/ft/upload' && req.method === 'POST') {
      const p = url.searchParams.get('path') || '';
      const data = await readBody(req);
      await ftUpload(conn, p, data);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, bytes: data.length }));
    } else {
      res.writeHead(404); res.end();
    }
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
  } finally {
    if (conn && conn.sock) conn.sock.destroy();
  }
}

const server = http.createServer((req, res) => {
  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="vnsite"' });
    res.end('Authentication required');
    return;
  }
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/ft/')) { handleFt(req, res, url); return; }
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, app: 'vnsite' }));
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    sendFile(res, path.join(__dirname, 'public', 'index.html'));
    return;
  }
  if (url.pathname.startsWith('/novnc/')) {
    const rel = url.pathname.slice('/novnc/'.length);
    const base = path.join(__dirname, 'node_modules', '@novnc', 'novnc');
    const filePath = path.normalize(path.join(base, rel));
    if (!filePath.startsWith(base)) { res.writeHead(403); res.end(); return; }
    sendFile(res, filePath);
    return;
  }
  const filePath = path.normalize(path.join(__dirname, 'public', url.pathname));
  if (!filePath.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); res.end(); return; }
  sendFile(res, filePath);
});

// WebSocket <-> TCP bridge. Browsers cannot open raw TCP sockets, so the
// RFB protocol runs in the browser (noVNC) and this server only relays
// bytes between the WebSocket and the VNC server's TCP port. Passwords
// are handled by the RFB handshake in the browser and never stored here.
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/websockify') { socket.destroy(); return; }
  if (!authorized(req)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }

  const host = (url.searchParams.get('host') || '').trim();
  const port = Number(url.searchParams.get('port') || 5900);
  const hostOk = /^[A-Za-z0-9._-]+$/.test(host) && host.length <= 253;
  const portOk = Number.isInteger(port) && port >= 1 && port <= 65535;
  if (!hostOk || !portOk) { socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'); socket.destroy(); return; }

  wss.handleUpgrade(req, socket, head, (ws) => {
    const tcp = net.connect({ host, port });
    tcp.setNoDelay(true);
    let closed = false;
    const closeBoth = () => {
      if (closed) return; closed = true;
      try { ws.close(); } catch {}
      tcp.destroy();
    };
    tcp.on('connect', () => console.log(`[vnsite] connected to ${host}:${port}`));
    tcp.on('data', (data) => { if (ws.readyState === ws.OPEN) ws.send(data); });
    tcp.on('error', (err) => {
      console.log(`[vnsite] TCP error ${host}:${port}: ${err.message}`);
      try { ws.close(1011, err.message.slice(0, 100)); } catch {}
      closeBoth();
    });
    tcp.on('close', closeBoth);
    ws.on('message', (data) => { if (!tcp.destroyed) tcp.write(data); });
    ws.on('close', closeBoth);
    ws.on('error', closeBoth);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[vnsite] listening on http://${HOST}:${PORT}`);
  if (!AUTH_USER && !AUTH_PASS) {
    console.log('[vnsite] WARNING: no VNSITE_USER/VNSITE_PASSWORD set; anyone who can reach this page can connect to VNC servers reachable from here.');
  }
});
