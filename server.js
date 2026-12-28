import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { handleRdpConnection } from './rdp-proxy.js';
import { handleSshConnection } from './ssh.js';
import { handleMcpMessage } from './mcp.js';
import { q, hashPassword, verifyPassword, encryptSecret, decryptSecret, ensureSingleUser, transaction } from './db.js';
import { buildExport, parseImport, mergeImport, AddressBookImportError, encryptExport, decryptExport, isEncryptedExport } from './address-book-transfer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 6080);
const HOST = process.env.HOST || '0.0.0.0';
// Modo monousuario sin contraseña (app GTK de escritorio): sin login, un
// solo usuario local. Solo es seguro si nadie más puede llegar al puerto,
// así que se exige loopback y se comprueba también la IP de cada petición.
const SINGLE_USER = process.env.VNSITE_SINGLE_USER === '1';
const LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'];
if (SINGLE_USER && !LOOPBACK_HOSTS.includes(HOST)) {
  console.error('[vnsite] VNSITE_SINGLE_USER exige HOST en loopback (127.0.0.1); abortando.');
  process.exit(1);
}
const localUser = SINGLE_USER ? ensureSingleUser() : null;
const isLoopbackReq = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1']
  .includes(req.socket.remoteAddress || '');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
};

const SESSION_COOKIE = 'vnsite_session';
const SESSION_MS = 30 * 24 * 3600 * 1000;

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const tokenHash = (t) => crypto.createHash('sha256').update(t).digest('hex');
function currentUser(req) {
  if (SINGLE_USER) return isLoopbackReq(req) ? localUser : null;
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  return q.sessionUser(tokenHash(token)) || null;
}
function sessionCookie(req, token, maxAgeSec) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}
function json(res, code, obj, extraHeaders = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(obj));
}
function readJson(req, maxBytes = 262144) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > maxBytes) req.destroy(); });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const cleanStr = (v, max = 200) => String(v ?? '').trim().slice(0, max);
function validEntryInput(b) {
  const name = cleanStr(b.name, 120);
  const protocol = ['vnc','rdp','ssh'].includes(b.protocol) ? b.protocol : null;
  const host = cleanStr(b.host, 253);
  const port = Number(b.port);
  if (!name || !protocol || !/^[A-Za-z0-9._-]+$/.test(host)) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { name, protocol, host, port, username: cleanStr(b.username, 120),
           favorite: b.favorite ? 1 : 0 };
}

// Grupo de una entrada: undefined = conservar el actual; null/''/0 = sin
// grupo; un id debe ser un grupo del propio usuario (aislamiento).
function groupIdFrom(b, userId, existing) {
  if (b.groupId === undefined) return existing ? (existing.group_id ?? null) : null;
  if (b.groupId === null || b.groupId === '' || b.groupId === 0) return null;
  const id = Number(b.groupId);
  if (!Number.isInteger(id) || id < 1 || !q.groupById(id, userId)) return undefined;
  return id;
}
function parentIdFrom(b, userId) {
  if (b.parentId === undefined || b.parentId === null || b.parentId === '' || b.parentId === 0) return null;
  const id = Number(b.parentId);
  if (!Number.isInteger(id) || id < 1 || !q.groupById(id, userId)) return undefined;
  return id;
}
// ¿Poner el grupo id bajo parentId crearía un ciclo? (él mismo o un
// descendiente suyo como padre).
function groupCycle(userId, id, parentId) {
  let cur = parentId;
  while (cur) {
    if (cur === id) return true;
    const row = q.groupById(cur, userId);
    cur = row ? row.parent_id : null;
  }
  return false;
}

function keyEncFrom(b, existing) {
  if (b.sshKey) return encryptSecret(JSON.stringify({ key: String(b.sshKey), passphrase: String(b.sshPassphrase || '') }));
  if (b.clearKey) return null;
  return existing ? existing.ssh_key_enc : null;
}

// MCP para agentes (spike): POST /mcp, JSON-RPC, token Bearer.
// Webapp: VNSITE_MCP_TOKEN + VNSITE_MCP_USER (usuario de la libreta).
// .deb monousuario: el lanzador GTK genera el token y lo deja en
// ~/.local/share/vnsite/mcp-token; el usuario es el local.
function mcpUser(req) {
  const token = process.env.VNSITE_MCP_TOKEN || '';
  if (!token) return null;
  const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(given); const b = Buffer.from(token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (SINGLE_USER) return isLoopbackReq(req) ? localUser : null;
  return q.userByName(process.env.VNSITE_MCP_USER || 'admin') || null;
}
async function handleMcp(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'MCP: usa POST' });
  const user = mcpUser(req);
  if (!user) return json(res, 401, { error: 'MCP no autorizado (revisa VNSITE_MCP_TOKEN)' });
  let msg;
  try { msg = await readJson(req); } catch { return json(res, 400, { error: 'JSON no válido' }); }
  const out = await handleMcpMessage(
    { id: user.id, username: user.username, role: user.role }, msg);
  if (!out) { res.writeHead(202); res.end(); return; }
  return json(res, 200, out);
}

async function handleApi(req, res, url) {
  const user = currentUser(req);
  const route = `${req.method} ${url.pathname}`;
  // Mutaciones: exigir cabecera propia (anti-CSRF junto a SameSite=Lax).
  if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'vnsite') {
    return json(res, 403, { error: 'Falta cabecera de petición' });
  }
  try {
    if (route === 'POST /api/login') {
      const b = await readJson(req);
      const row = q.userByName(cleanStr(b.username, 120));
      if (!row || !verifyPassword(String(b.password || ''), row.password_hash)) {
        return json(res, 401, { error: 'Usuario o contraseña incorrectos' });
      }
      const token = crypto.randomBytes(32).toString('base64url');
      q.createSession(tokenHash(token), row.id, Date.now() + SESSION_MS);
      return json(res, 200, { user: { id: row.id, username: row.username, role: row.role },
        prefs: q.getPrefs(row.id) },
        { 'Set-Cookie': sessionCookie(req, token, SESSION_MS / 1000) });
    }
    if (!user) return json(res, 401, { error: 'No autenticado' });
    if (route === 'POST /api/logout') {
      const token = parseCookies(req)[SESSION_COOKIE];
      if (token) q.deleteSession(tokenHash(token));
      return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
    }
    if (route === 'GET /api/me') return json(res, 200, { user, prefs: q.getPrefs(user.id), singleUser: SINGLE_USER });
    if (route === 'PUT /api/me/prefs') {
      const b = await readJson(req);
      const current = q.getPrefs(user.id);
      const next = {
        shareClipboard: typeof b.shareClipboard === 'boolean' ? b.shareClipboard : current.shareClipboard,
        whatsNewSeen: typeof b.whatsNewSeen === 'string' ? cleanStr(b.whatsNewSeen, 64) : current.whatsNewSeen,
      };
      q.setPrefs(user.id, next);
      return json(res, 200, { prefs: next });
    }
    if (route === 'POST /api/me/password') {
      if (SINGLE_USER) return json(res, 403, { error: 'Modo monousuario: sin contraseña' });
      const b = await readJson(req);
      const row = q.userFullById(user.id);
      if (!verifyPassword(String(b.current || ''), row.password_hash)) {
        return json(res, 401, { error: 'La contraseña actual no es correcta' });
      }
      if (String(b.next || '').length < 8) return json(res, 400, { error: 'La nueva contraseña debe tener al menos 8 caracteres' });
      q.setUserPassword(user.id, hashPassword(String(b.next)));
      return json(res, 200, { ok: true });
    }
    if (route === 'GET /api/address-book/export' || route === 'POST /api/address-book/export') {
      const b = req.method === 'POST' ? await readJson(req) : {};
      const includeSecrets = b.includeSecrets === true;
      const passphrase = typeof b.passphrase === 'string' ? b.passphrase : '';
      if (passphrase && passphrase.length < 8) {
        return json(res, 400, { error: 'La frase de paso debe tener al menos 8 caracteres' });
      }
      const groups = q.listGroups(user.id).map((g) => ({ id: g.id, name: g.name, parentId: g.parent_id ?? null }));
      let entries;
      if (includeSecrets) {
        // Solo a su dueño autenticado y solo si lo pide expresamente:
        // o el cliente lo cifra con su frase (WebCrypto), o lo cifra
        // aquí el servidor si el navegador no tiene WebCrypto. La
        // frase no se guarda ni se registra.
        entries = q.listEntriesFull(user.id).map((e) => {
          let sshKey = ''; let sshPassphrase = '';
          if (e.ssh_key_enc) {
            try {
              const parsed = JSON.parse(decryptSecret(e.ssh_key_enc));
              sshKey = parsed.key || ''; sshPassphrase = parsed.passphrase || '';
            } catch { /* clave ilegible: se exporta sin ella */ }
          }
          return { ...e, favorite: !!e.favorite, groupId: e.group_id ?? null,
            password: e.password_enc ? decryptSecret(e.password_enc) : '',
            sshKey, sshPassphrase };
        });
      } else {
        entries = q.listEntries(user.id).map((e) => ({ ...e, favorite: !!e.favorite,
          hasPassword: !!e.has_password, hasSshKey: !!e.has_key, groupId: e.group_id ?? null }));
      }
      const plain = buildExport(groups, entries, new Date().toISOString(), { includeSecrets });
      return json(res, 200, includeSecrets && passphrase ? encryptExport(plain, passphrase) : plain);
    }
    if (route === 'POST /api/address-book/import') {
      const b = await readJson(req, 5 * 1024 * 1024);
      // Archivo cifrado: o el cliente ya lo descifró con WebCrypto, o
      // llega el sobre con la frase para descifrarlo aquí (respaldo sin
      // WebCrypto). Frase incorrecta: error y libreta intacta.
      let data = b;
      let passphrase = '';
      if (b && typeof b === 'object' && 'data' in b) {
        data = b.data;
        passphrase = typeof b.passphrase === 'string' ? b.passphrase : '';
      }
      let parsed;
      try {
        if (isEncryptedExport(data)) {
          if (!passphrase) {
            return json(res, 400, { error: 'Este archivo está cifrado: introduce la frase de paso para importarlo' });
          }
          data = decryptExport(data, passphrase);
        }
        parsed = parseImport(data);
      }
      catch (err) {
        if (err instanceof AddressBookImportError) return json(res, 400, { error: err.message });
        throw err;
      }
      const existingGroups = q.listGroups(user.id).map((g) => ({ id: g.id, name: g.name, parentId: g.parent_id ?? null }));
      const existingEntries = q.listEntries(user.id);
      const summary = transaction(() => mergeImport(parsed, existingGroups, existingEntries, {
        createGroup: (name, parentId) => Number(q.createGroup({ user_id: user.id, name, parent_id: parentId }).lastInsertRowid),
        createEntry: (e, groupId) => q.createEntry({ ...e, user_id: user.id, group_id: groupId,
          // Secretos importados del sobre cifrado: quedan cifrados en
          // reposo como los demás, con la clave de esta instalación.
          password_enc: e.password ? encryptSecret(e.password) : null,
          ssh_key_enc: e.sshKey
            ? encryptSecret(JSON.stringify({ key: e.sshKey, passphrase: e.sshPassphrase || '' }))
            : null }),
      }));
      return json(res, 200, { ok: true, ...summary });
    }
    if (route === 'GET /api/entries') {
      return json(res, 200, { entries: q.listEntries(user.id).map((e) => ({ ...e, favorite: !!e.favorite, hasPassword: !!e.has_password, hasKey: !!e.has_key, groupId: e.group_id ?? null })) });
    }
    if (route === 'POST /api/entries') {
      const b = await readJson(req);
      const e = validEntryInput(b);
      if (!e) return json(res, 400, { error: 'Datos de la entrada no válidos' });
      const group_id = groupIdFrom(b, user.id, null);
      if (group_id === undefined) return json(res, 400, { error: 'Grupo no válido' });
      const info = q.createEntry({ ...e, user_id: user.id, group_id,
        password_enc: b.password ? encryptSecret(String(b.password)) : null,
        ssh_key_enc: keyEncFrom(b, null) });
      return json(res, 201, { id: Number(info.lastInsertRowid) });
    }
    const entryMatch = url.pathname.match(/^\/api\/entries\/(\d+)(\/connect)?$/);
    if (entryMatch) {
      const id = Number(entryMatch[1]);
      const existing = q.entryById(id, user.id);
      if (!existing) return json(res, 404, { error: 'Entrada no encontrada' });
      if (req.method === 'POST' && entryMatch[2]) {
        q.touchEntry(id, user.id);
        // La contraseña descifrada solo se entrega a su dueño autenticado,
        // en el momento de conectar (el cliente VNC/RDP corre en el navegador).
        // SSH: los secretos no vuelven al navegador; el puente /ssh los
        // lee cifrados de la libreta con el entryId.
        const isSsh = existing.protocol === 'ssh';
        return json(res, 200, { entry: { id, name: existing.name, protocol: existing.protocol,
          host: existing.host, port: existing.port, username: existing.username,
          hasPassword: !!existing.password_enc, hasKey: !!existing.ssh_key_enc, groupId: existing.group_id ?? null,
          password: isSsh ? '' : decryptSecret(existing.password_enc) } });
      }
      if (req.method === 'PUT') {
        const b = await readJson(req);
        const e = validEntryInput(b);
        if (!e) return json(res, 400, { error: 'Datos de la entrada no válidos' });
        let password_enc = existing.password_enc;
        if (b.password) password_enc = encryptSecret(String(b.password));
        else if (b.clearPassword) password_enc = null;
        const group_id = groupIdFrom(b, user.id, existing);
        if (group_id === undefined) return json(res, 400, { error: 'Grupo no válido' });
        q.updateEntry({ ...e, id, user_id: user.id, group_id, password_enc, ssh_key_enc: keyEncFrom(b, existing) });
        return json(res, 200, { ok: true });
      }
      if (req.method === 'DELETE') { q.deleteEntry(id, user.id); return json(res, 200, { ok: true }); }
    }
    if (route === 'GET /api/groups') {
      return json(res, 200, { groups: q.listGroups(user.id).map((g) => ({
        id: g.id, name: g.name, parentId: g.parent_id ?? null, sortOrder: g.sort_order })) });
    }
    if (route === 'POST /api/groups') {
      const b = await readJson(req);
      const name = cleanStr(b.name, 120);
      const parent_id = parentIdFrom(b, user.id);
      if (!name) return json(res, 400, { error: 'El grupo necesita un nombre' });
      if (parent_id === undefined) return json(res, 400, { error: 'Grupo padre no válido' });
      const info = q.createGroup({ user_id: user.id, name, parent_id });
      return json(res, 201, { id: Number(info.lastInsertRowid) });
    }
    const groupMatch = url.pathname.match(/^\/api\/groups\/(\d+)$/);
    if (groupMatch) {
      const id = Number(groupMatch[1]);
      const existing = q.groupById(id, user.id);
      if (!existing) return json(res, 404, { error: 'Grupo no encontrado' });
      if (req.method === 'PUT') {
        const b = await readJson(req);
        const name = b.name === undefined ? existing.name : cleanStr(b.name, 120);
        const parent_id = b.parentId === undefined ? (existing.parent_id ?? null) : parentIdFrom(b, user.id);
        if (!name) return json(res, 400, { error: 'El grupo necesita un nombre' });
        if (parent_id === undefined) return json(res, 400, { error: 'Grupo padre no válido' });
        if (groupCycle(user.id, id, parent_id)) {
          return json(res, 400, { error: 'Un grupo no puede estar dentro de sí mismo ni de uno de sus subgrupos' });
        }
        q.updateGroup({ id, user_id: user.id, name, parent_id });
        return json(res, 200, { ok: true });
      }
      if (req.method === 'DELETE') { q.deleteGroup(id, user.id); return json(res, 200, { ok: true }); }
    }
    if (url.pathname.startsWith('/api/admin/')) {
      if (user.role !== 'admin') return json(res, 403, { error: 'Solo administradores' });
      if (route === 'GET /api/admin/users') return json(res, 200, { users: q.listUsers() });
      if (route === 'POST /api/admin/users') {
        const b = await readJson(req);
        const username = cleanStr(b.username, 120);
        const role = b.role === 'admin' ? 'admin' : 'user';
        if (!username || String(b.password || '').length < 8) {
          return json(res, 400, { error: 'Usuario y contraseña de al menos 8 caracteres' });
        }
        if (q.userByName(username)) return json(res, 409, { error: 'Ese usuario ya existe' });
        const info = q.createUser(username, hashPassword(String(b.password)), role);
        return json(res, 201, { id: Number(info.lastInsertRowid) });
      }
      const userMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)$/);
      if (userMatch) {
        const id = Number(userMatch[1]);
        const target = q.userById(id);
        if (!target) return json(res, 404, { error: 'Usuario no encontrado' });
        if (req.method === 'PUT') {
          const b = await readJson(req);
          const username = cleanStr(b.username, 120) || target.username;
          const role = b.role === 'admin' ? 'admin' : 'user';
          if (target.role === 'admin' && role !== 'admin' && q.adminCount() <= 1) {
            return json(res, 400, { error: 'Debe quedar al menos un administrador' });
          }
          const clash = q.userByName(username);
          if (clash && clash.id !== id) return json(res, 409, { error: 'Ese usuario ya existe' });
          q.updateUser(id, username, role);
          if (b.password) {
            if (String(b.password).length < 8) return json(res, 400, { error: 'Contraseña de al menos 8 caracteres' });
            q.setUserPassword(id, hashPassword(String(b.password)));
            if (id !== user.id) q.deleteUserSessions(id);
          }
          return json(res, 200, { ok: true });
        }
        if (req.method === 'DELETE') {
          if (id === user.id) return json(res, 400, { error: 'No puedes borrar tu propia cuenta' });
          if (target.role === 'admin' && q.adminCount() <= 1) {
            return json(res, 400, { error: 'Debe quedar al menos un administrador' });
          }
          q.deleteUser(id);
          return json(res, 200, { ok: true });
        }
      }
    }
    return json(res, 404, { error: 'Ruta no encontrada' });
  } catch (err) {
    console.log('[vnsite] API error:', err.message);
    return json(res, 500, { error: 'Error interno' });
  }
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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/mcp') { handleMcp(req, res); return; }
  if (url.pathname.startsWith('/api/')) { handleApi(req, res, url); return; }
  // La página y sus assets se sirven sin sesión (la pantalla de login vive
  // en la propia página); los datos y los puentes WS exigen sesión.
  if ((url.pathname.startsWith('/novnc/') || url.pathname.startsWith('/ironrdp/') || url.pathname.startsWith('/xterm')) && !currentUser(req)) {
    res.writeHead(401); res.end('Authentication required'); return;
  }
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
  if (url.pathname.startsWith('/ironrdp/')) {
    const rel = url.pathname.slice('/ironrdp/'.length);
    const base = path.join(__dirname, 'node_modules', 'ironrdp-wasm', 'pkg');
    const filePath = path.normalize(path.join(base, rel));
    if (!filePath.startsWith(base)) { res.writeHead(403); res.end(); return; }
    sendFile(res, filePath);
    return;
  }
  if (url.pathname.startsWith('/xterm/') || url.pathname.startsWith('/xterm-fit/')) {
    const isFit = url.pathname.startsWith('/xterm-fit/');
    const rel = url.pathname.slice(isFit ? '/xterm-fit/'.length : '/xterm/'.length);
    const base = path.join(__dirname, 'node_modules', '@xterm', isFit ? 'addon-fit' : 'xterm');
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
// bytes between the WebSocket and the VNC server's TCP port. Saved PC
// passwords live encrypted in SQLite (see db.js) and are only handed to
// their authenticated owner at connect time.
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/websockify' && url.pathname !== '/rdp' && url.pathname !== '/ssh') { socket.destroy(); return; }
  if (!currentUser(req)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }

  if (url.pathname === '/rdp') {
    wss.handleUpgrade(req, socket, head, (ws) => handleRdpConnection(ws));
    return;
  }
  if (url.pathname === '/ssh') {
    const user = currentUser(req);
    wss.handleUpgrade(req, socket, head, (ws) => handleSshConnection(ws, user));
    return;
  }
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
  console.log(`[vnsite] listening on http://${HOST}:${server.address().port}`);
  console.log(SINGLE_USER
    ? '[vnsite] modo monousuario sin contraseña (solo loopback).'
    : '[vnsite] login de usuarios activo; libreta privada por usuario.');
});
