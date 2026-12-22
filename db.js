import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const DATA_DIR = process.env.VNSITE_DATA_DIR || path.join(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

function loadKey() {
  const fromEnv = process.env.VNSITE_ENCRYPTION_KEY || '';
  if (fromEnv) {
    const key = Buffer.from(fromEnv, 'base64');
    if (key.length !== 32) throw new Error('VNSITE_ENCRYPTION_KEY debe ser base64 de 32 bytes');
    return key;
  }
  const keyPath = path.join(DATA_DIR, 'encryption.key');
  if (fs.existsSync(keyPath)) {
    const key = Buffer.from(fs.readFileSync(keyPath, 'utf8').trim(), 'base64');
    if (key.length !== 32) throw new Error('encryption.key corrupta');
    return key;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, key.toString('base64') + '\n', { mode: 0o600 });
  return key;
}
const KEY = loadKey();

const db = new DatabaseSync(path.join(DATA_DIR, 'vnsite.sqlite'));
db.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS users(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin','user')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS sessions(
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS user_prefs(
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    share_clipboard INTEGER NOT NULL DEFAULT 1,
    whats_new_seen TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS groups(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    parent_id INTEGER REFERENCES groups(id) ON DELETE SET NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS entries(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    protocol TEXT NOT NULL CHECK(protocol IN ('vnc','rdp','ssh')),
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    username TEXT NOT NULL DEFAULT '',
    password_enc TEXT,
    favorite INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Migración: bases creadas antes de SSH tienen CHECK sin 'ssh' y sin
// columna de clave. Se recrea la tabla conservando las entradas.
{
  const cols = db.prepare("PRAGMA table_info(entries)").all().map((c) => c.name);
  if (!cols.includes('ssh_key_enc')) {
    db.exec('ALTER TABLE entries ADD COLUMN ssh_key_enc TEXT');
  }
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='entries'").get().sql;
  if (!sql.includes("'ssh'")) {
    db.exec(`
      PRAGMA foreign_keys=OFF;
      CREATE TABLE entries_new(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        protocol TEXT NOT NULL CHECK(protocol IN ('vnc','rdp','ssh')),
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        username TEXT NOT NULL DEFAULT '',
        password_enc TEXT,
        ssh_key_enc TEXT,
        favorite INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO entries_new(id,user_id,name,protocol,host,port,username,password_enc,ssh_key_enc,favorite,last_used_at,created_at,updated_at)
        SELECT id,user_id,name,protocol,host,port,username,password_enc,ssh_key_enc,favorite,last_used_at,created_at,updated_at FROM entries;
      DROP TABLE entries;
      ALTER TABLE entries_new RENAME TO entries;
      PRAGMA foreign_keys=ON;
    `);
  }
}

// Migración: grupos de la libreta. Tabla groups (árbol por usuario, padre
// opcional, profundidad arbitraria) y entries.group_id (NULL = sin grupo).
// Idempotente y sin perder entradas existentes.
{
  db.exec(`CREATE TABLE IF NOT EXISTS groups(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    parent_id INTEGER REFERENCES groups(id) ON DELETE SET NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  const cols = db.prepare("PRAGMA table_info(entries)").all().map((c) => c.name);
  if (!cols.includes('group_id')) {
    db.exec('ALTER TABLE entries ADD COLUMN group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL');
  }
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}`;
}
export function verifyPassword(password, stored) {
  try {
    const [, n, r, p, saltB64, hashB64] = stored.split('$');
    const expected = Buffer.from(hashB64, 'base64');
    const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length,
      { N: Number(n), r: Number(r), p: Number(p) });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch { return false; }
}

export function encryptSecret(plain) {
  if (!plain) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}
export function decryptSecret(stored) {
  if (!stored) return '';
  const [iv, tag, data] = stored.split('.').map((s) => Buffer.from(s, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

// Primer admin por entorno si aún no hay usuarios.
const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
if (userCount === 0 && process.env.VNSITE_SINGLE_USER !== '1') {
  const adminUser = process.env.VNSITE_ADMIN_USER || 'admin';
  const adminPass = process.env.VNSITE_ADMIN_PASSWORD || '';
  if (adminPass) {
    db.prepare('INSERT INTO users(username,password_hash,role) VALUES(?,?,?)')
      .run(adminUser, hashPassword(adminPass), 'admin');
    console.log(`[vnsite] admin inicial creado: ${adminUser}`);
  } else {
    console.log('[vnsite] WARNING: sin usuarios y sin VNSITE_ADMIN_PASSWORD; nadie podrá entrar. Define VNSITE_ADMIN_USER/VNSITE_ADMIN_PASSWORD y reinicia.');
  }
}

// Modo monousuario (app de escritorio GTK): un único usuario local sin
// contraseña utilizable. La autenticación la da el propio sistema
// operativo (sesión del usuario) y el servidor solo escucha en loopback;
// ver VNSITE_SINGLE_USER en server.js.
export function ensureSingleUser() {
  let row = db.prepare('SELECT id,username,role FROM users WHERE username=?').get('local');
  if (!row) {
    const info = db.prepare('INSERT INTO users(username,password_hash,role) VALUES(?,?,?)')
      .run('local', hashPassword(crypto.randomBytes(32).toString('base64')), 'user');
    row = { id: Number(info.lastInsertRowid), username: 'local', role: 'user' };
    console.log('[vnsite] usuario local monousuario creado');
  }
  return row;
}

// Transacción todo-o-nada (importar la libreta: o entra entera o nada).
export function transaction(fn) {
  db.exec('BEGIN');
  try { const out = fn(); db.exec('COMMIT'); return out; }
  catch (err) { db.exec('ROLLBACK'); throw err; }
}

export const q = {
  userByName: (u) => db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(u),
  userById: (id) => db.prepare('SELECT id,username,role,created_at FROM users WHERE id=?').get(id),
  userFullById: (id) => db.prepare('SELECT * FROM users WHERE id=?').get(id),
  listUsers: () => db.prepare('SELECT id,username,role,created_at FROM users ORDER BY username COLLATE NOCASE').all(),
  createUser: (u, h, r) => db.prepare('INSERT INTO users(username,password_hash,role) VALUES(?,?,?)').run(u, h, r),
  updateUser: (id, u, r) => db.prepare('UPDATE users SET username=?, role=? WHERE id=?').run(u, r, id),
  setUserPassword: (id, h) => db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(h, id),
  deleteUser: (id) => db.prepare('DELETE FROM users WHERE id=?').run(id),
  adminCount: () => db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin'").get().n,
  createSession: (th, uid, exp) => db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(th, uid, exp),
  sessionUser: (th) => db.prepare(`SELECT u.id,u.username,u.role FROM sessions s JOIN users u ON u.id=s.user_id
                                     WHERE s.token_hash=? AND s.expires_at>?`).get(th, Date.now()),
  deleteSession: (th) => db.prepare('DELETE FROM sessions WHERE token_hash=?').run(th),
  deleteUserSessions: (uid) => db.prepare('DELETE FROM sessions WHERE user_id=?').run(uid),
  listEntries: (uid) => db.prepare(`SELECT id,name,protocol,host,port,username,group_id,
      (password_enc IS NOT NULL) AS has_password,
      (ssh_key_enc IS NOT NULL) AS has_key, favorite, last_used_at
      FROM entries WHERE user_id=?
      ORDER BY favorite DESC, last_used_at IS NULL, last_used_at DESC, name COLLATE NOCASE`).all(uid),
  entryById: (id, uid) => db.prepare('SELECT * FROM entries WHERE id=? AND user_id=?').get(id, uid),
  // Solo para la exportación cifrada con frase de paso: incluye los
  // secretos cifrados en reposo, que el servidor descifra en memoria.
  listEntriesFull: (uid) => db.prepare('SELECT * FROM entries WHERE user_id=?').all(uid),
  createEntry: (e) => db.prepare(`INSERT INTO entries(user_id,name,protocol,host,port,username,password_enc,ssh_key_enc,favorite,group_id)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(e.user_id, e.name, e.protocol, e.host, e.port, e.username, e.password_enc, e.ssh_key_enc || null, e.favorite, e.group_id ?? null),
  updateEntry: (e) => db.prepare(`UPDATE entries SET name=?,protocol=?,host=?,port=?,username=?,password_enc=?,ssh_key_enc=?,favorite=?,group_id=?,updated_at=datetime('now')
      WHERE id=? AND user_id=?`).run(e.name, e.protocol, e.host, e.port, e.username, e.password_enc, e.ssh_key_enc || null, e.favorite, e.group_id ?? null, e.id, e.user_id),
  // Grupos de la libreta: árbol por usuario. Borrar un grupo nunca pierde
  // datos: sus subgrupos y sus entradas suben al grupo padre (o quedan sin
  // grupo si era raíz).
  listGroups: (uid) => db.prepare(`SELECT id,name,parent_id,sort_order FROM groups
      WHERE user_id=? ORDER BY sort_order, name COLLATE NOCASE`).all(uid),
  groupById: (id, uid) => db.prepare('SELECT * FROM groups WHERE id=? AND user_id=?').get(id, uid),
  createGroup: (g) => db.prepare(`INSERT INTO groups(user_id,name,parent_id,sort_order)
      VALUES(?,?,?,(SELECT COALESCE(MAX(sort_order),0)+1 FROM groups WHERE user_id=? AND parent_id IS ?))`)
    .run(g.user_id, g.name, g.parent_id ?? null, g.user_id, g.parent_id ?? null),
  updateGroup: (g) => db.prepare(`UPDATE groups SET name=?,parent_id=?,updated_at=datetime('now')
      WHERE id=? AND user_id=?`).run(g.name, g.parent_id ?? null, g.id, g.user_id),
  deleteGroup: (id, uid) => {
    const group = db.prepare('SELECT * FROM groups WHERE id=? AND user_id=?').get(id, uid);
    if (!group) return false;
    db.exec('BEGIN');
    try {
      db.prepare('UPDATE groups SET parent_id=? WHERE parent_id=? AND user_id=?')
        .run(group.parent_id ?? null, id, uid);
      db.prepare('UPDATE entries SET group_id=? WHERE group_id=? AND user_id=?')
        .run(group.parent_id ?? null, id, uid);
      db.prepare('DELETE FROM groups WHERE id=? AND user_id=?').run(id, uid);
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
    return true;
  },
  deleteEntry: (id, uid) => db.prepare('DELETE FROM entries WHERE id=? AND user_id=?').run(id, uid),
  touchEntry: (id, uid) => db.prepare("UPDATE entries SET last_used_at=datetime('now') WHERE id=? AND user_id=?").run(id, uid),
  // Preferencias por usuario: portapapeles compartido y última versión del
  // diálogo de novedades vista. Sin fila = valores por defecto.
  getPrefs: (uid) => {
    const row = db.prepare('SELECT share_clipboard, whats_new_seen FROM user_prefs WHERE user_id=?').get(uid);
    return {
      shareClipboard: row ? !!row.share_clipboard : true,
      whatsNewSeen: row ? row.whats_new_seen : '',
    };
  },
  setPrefs: (uid, prefs) => db.prepare(`INSERT INTO user_prefs(user_id,share_clipboard,whats_new_seen)
      VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET
      share_clipboard=excluded.share_clipboard, whats_new_seen=excluded.whats_new_seen`)
    .run(uid, prefs.shareClipboard ? 1 : 0, String(prefs.whatsNewSeen || '').slice(0, 64)),
};
export { DATA_DIR };
