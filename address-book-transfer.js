// Exportar/importar la libreta de direcciones en JSON.
//
// Formato versionado y legible, con los grupos anidados como en la app:
//   { format: 'vnsite-address-book', version: 1, exportedAt,
//     groups: [{ name, groups: [...], entries: [...] }],
//     entries: [ordenadores sin grupo] }
//
// Seguridad: por defecto las contraseñas y claves SSH guardadas no salen
// en el archivo; solo se marca hasPassword/hasSshKey. Si el usuario lo
// pide expresamente, la exportación puede incluirlas dentro de un sobre
// cifrado con una frase de paso que solo él conoce (AES-256-GCM, clave
// PBKDF2-HMAC-SHA256 de 600.000 iteraciones; ver public/address-book-
// crypto.js, mismo formato en cliente y servidor). En claro nunca van
// en el archivo: el objeto con secretos solo existe en memoria entre el
// servidor y el cifrado. Al importar un archivo sin cifrar se siguen
// ignorando campos de secreto que vengan en él.

import crypto from 'node:crypto';

export const ADDRESS_BOOK_FORMAT = 'vnsite-address-book';
export const ADDRESS_BOOK_VERSION = 1;
export const ENCRYPTED_VERSION = 2;
export const PBKDF2_ITERATIONS = 600000;

const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const norm = (v) => clean(v, 300).toLocaleLowerCase('es');

function exportEntry(e, includeSecrets) {
  const out = {
    name: e.name,
    protocol: e.protocol,
    host: e.host,
    port: e.port,
    username: e.username || '',
    favorite: !!e.favorite,
    hasPassword: !!(e.hasPassword ?? e.has_password ?? e.password),
    hasSshKey: !!(e.hasSshKey ?? e.has_key ?? e.sshKey),
  };
  // Solo para cifrar a continuación con la frase de paso del usuario.
  if (includeSecrets) {
    if (e.password) out.password = e.password;
    if (e.sshKey) {
      out.sshKey = e.sshKey;
      if (e.sshPassphrase) out.sshPassphrase = e.sshPassphrase;
    }
  }
  return out;
}

// groups: [{id,name,parentId}] · entries: [{...,groupId}] (forma de la API).
export function buildExport(groups, entries, exportedAt = new Date().toISOString(), { includeSecrets = false } = {}) {
  const byParent = new Map();
  for (const g of groups) {
    const key = g.parentId ?? null;
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(g);
  }
  const byGroup = new Map();
  for (const e of entries) {
    const key = e.groupId ?? null;
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(e);
  }
  const sortByName = (a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' });
  const node = (g, seen) => {
    if (seen.has(g.id)) return { name: g.name, groups: [], entries: [] };
    const next = new Set(seen).add(g.id);
    return {
      name: g.name,
      groups: (byParent.get(g.id) || []).slice().sort(sortByName).map((c) => node(c, next)),
      entries: (byGroup.get(g.id) || []).slice().sort(sortByName).map((e) => exportEntry(e, includeSecrets)),
    };
  };
  return {
    format: ADDRESS_BOOK_FORMAT,
    version: ADDRESS_BOOK_VERSION,
    ...(includeSecrets ? { secretsIncluded: true } : {}),
    exportedAt,
    groups: (byParent.get(null) || []).slice().sort(sortByName).map((g) => node(g, new Set())),
    entries: (byGroup.get(null) || []).slice().sort(sortByName).map((e) => exportEntry(e, includeSecrets)),
  };
}

export class AddressBookImportError extends Error {}

function validEntry(raw, where, acceptSecrets = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AddressBookImportError(`${where}: cada ordenador debe ser un objeto`);
  }
  const name = clean(raw.name, 120);
  const protocol = ['vnc', 'rdp', 'ssh'].includes(raw.protocol) ? raw.protocol : null;
  const host = clean(raw.host, 253);
  const port = Number(raw.port);
  if (!name) throw new AddressBookImportError(`${where}: falta el nombre de un ordenador`);
  if (!protocol) throw new AddressBookImportError(`${where} «${name}»: protocolo no válido (vnc, rdp o ssh)`);
  if (!/^[A-Za-z0-9._-]+$/.test(host)) throw new AddressBookImportError(`${where} «${name}»: IP o host no válido`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AddressBookImportError(`${where} «${name}»: puerto no válido`);
  }
  const out = { name, protocol, host, port, username: clean(raw.username, 120), favorite: raw.favorite ? 1 : 0 };
  // Los secretos solo se aceptan si venían dentro del sobre cifrado
  // (secretsIncluded tras descifrar); en un archivo en claro se ignoran.
  if (acceptSecrets) {
    if (typeof raw.password === 'string' && raw.password) out.password = raw.password.slice(0, 1024);
    if (typeof raw.sshKey === 'string' && raw.sshKey) {
      out.sshKey = raw.sshKey.slice(0, 65536);
      if (typeof raw.sshPassphrase === 'string' && raw.sshPassphrase) {
        out.sshPassphrase = raw.sshPassphrase.slice(0, 1024);
      }
    }
  }
  return out;
}

function validGroup(raw, where, depth, acceptSecrets = false) {
  if (depth > 32) throw new AddressBookImportError(`${where}: demasiados niveles de subgrupos`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AddressBookImportError(`${where}: cada grupo debe ser un objeto`);
  }
  const name = clean(raw.name, 120);
  if (!name) throw new AddressBookImportError(`${where}: falta el nombre de un grupo`);
  const groups = raw.groups ?? [];
  const entries = raw.entries ?? [];
  if (!Array.isArray(groups) || !Array.isArray(entries)) {
    throw new AddressBookImportError(`Grupo «${name}»: groups y entries deben ser listas`);
  }
  return {
    name,
    groups: groups.map((g, i) => validGroup(g, `Grupo «${name}»`, depth + 1, acceptSecrets)),
    entries: entries.map((e) => validEntry(e, `Grupo «${name}»`, acceptSecrets)),
  };
}

// Valida el archivo entero antes de tocar nada: si algo no cuadra, se
// rechaza todo y la libreta queda como estaba.
export function parseImport(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new AddressBookImportError('El archivo no contiene un objeto JSON de libreta');
  }
  if (data.format !== ADDRESS_BOOK_FORMAT) {
    throw new AddressBookImportError('El archivo no es una libreta de vnsite (falta format: "vnsite-address-book")');
  }
  if (data.version !== ADDRESS_BOOK_VERSION) {
    throw new AddressBookImportError(`Versión de libreta no soportada: ${JSON.stringify(data.version)}`);
  }
  const groups = data.groups ?? [];
  const entries = data.entries ?? [];
  if (!Array.isArray(groups) || !Array.isArray(entries)) {
    throw new AddressBookImportError('groups y entries deben ser listas');
  }
  const acceptSecrets = data.secretsIncluded === true;
  return {
    groups: groups.map((g) => validGroup(g, 'Libreta', 0, acceptSecrets)),
    entries: entries.map((e) => validEntry(e, 'Libreta', acceptSecrets)),
  };
}

// ---------- Sobre cifrado con frase de paso (lado servidor) ----------
// Mismo formato que public/address-book-crypto.js: AES-256-GCM con la
// etiqueta de autenticación al final del payload, como hace WebCrypto.
// Sirve de respaldo cuando el navegador no tiene WebCrypto (HTTP en IP
// interna); la frase solo se usa para derivar la clave, no se guarda.
export function isEncryptedExport(data) {
  return !!data && typeof data === 'object'
    && data.format === ADDRESS_BOOK_FORMAT
    && data.encrypted === true
    && typeof data.payload === 'string'
    && !!data.encryption;
}

function deriveKey(passphrase, salt, iterations) {
  return crypto.pbkdf2Sync(passphrase, salt, iterations, 32, 'sha256');
}

export function encryptExport(plain, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt, PBKDF2_ITERATIONS), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(plain), 'utf8'), cipher.final()]);
  return {
    format: ADDRESS_BOOK_FORMAT,
    version: ENCRYPTED_VERSION,
    encrypted: true,
    exportedAt: plain.exportedAt || new Date().toISOString(),
    encryption: {
      algorithm: 'AES-GCM', kdf: 'PBKDF2', hash: 'SHA-256',
      iterations: PBKDF2_ITERATIONS,
      salt: salt.toString('base64'), iv: iv.toString('base64'),
    },
    payload: Buffer.concat([data, cipher.getAuthTag()]).toString('base64'),
  };
}

export function decryptExport(envelope, passphrase) {
  if (!isEncryptedExport(envelope)) {
    throw new AddressBookImportError('El archivo no es una libreta cifrada de vnsite');
  }
  const enc = envelope.encryption;
  const iterations = Number(enc.iterations);
  if (enc.algorithm !== 'AES-GCM' || enc.kdf !== 'PBKDF2' || enc.hash !== 'SHA-256'
      || !Number.isInteger(iterations) || iterations < 100000 || iterations > 2000000) {
    throw new AddressBookImportError('Parámetros de cifrado no soportados en el archivo');
  }
  const salt = Buffer.from(String(enc.salt || ''), 'base64');
  const iv = Buffer.from(String(enc.iv || ''), 'base64');
  const payload = Buffer.from(envelope.payload, 'base64');
  if (salt.length !== 16 || iv.length !== 12 || payload.length < 17) {
    throw new AddressBookImportError('El archivo cifrado está dañado; no se ha importado nada');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(passphrase, salt, iterations), iv);
  decipher.setAuthTag(payload.subarray(payload.length - 16));
  let text;
  try {
    text = Buffer.concat([
      decipher.update(payload.subarray(0, payload.length - 16)), decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new AddressBookImportError('Frase de paso incorrecta o archivo dañado; no se ha importado nada');
  }
  try { return JSON.parse(text); } catch {
    throw new AddressBookImportError('El contenido descifrado no es una libreta válida; no se ha importado nada');
  }
}

const entryKey = (e) => [norm(e.name), e.protocol, norm(e.host), e.port, norm(e.username)].join('|');

// Fusiona lo importado con lo existente sin destruir nada:
// - un grupo cuya ruta ya existe (sin distinguir mayúsculas) se reutiliza;
// - un ordenador idéntico (nombre, protocolo, host, puerto y usuario) se
//   salta, esté donde esté; el resto se añade en su grupo.
// createGroup(name, parentId) -> id · createEntry(entry, groupId)
export function mergeImport(parsed, existingGroups, existingEntries, { createGroup, createEntry }) {
  const summary = { groupsCreated: 0, groupsReused: 0, entriesImported: 0, entriesSkipped: 0 };
  const groupIdByPath = new Map();
  const byId = new Map(existingGroups.map((g) => [g.id, g]));
  const pathOf = (g) => {
    const parts = [];
    let cur = g;
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      parts.unshift(norm(cur.name));
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    return parts.join('/');
  };
  for (const g of existingGroups) groupIdByPath.set(pathOf(g), g.id);

  const seenEntries = new Set(existingEntries.map(entryKey));
  const addEntries = (list, groupId) => {
    for (const e of list) {
      const key = entryKey(e);
      if (seenEntries.has(key)) { summary.entriesSkipped++; continue; }
      seenEntries.add(key);
      createEntry(e, groupId);
      summary.entriesImported++;
    }
  };
  const addGroup = (node, parentId, parentPath) => {
    const path = parentPath ? `${parentPath}/${norm(node.name)}` : norm(node.name);
    let id = groupIdByPath.get(path);
    if (id === undefined) {
      id = createGroup(node.name, parentId);
      groupIdByPath.set(path, id);
      summary.groupsCreated++;
    } else {
      summary.groupsReused++;
    }
    addEntries(node.entries, id);
    for (const child of node.groups) addGroup(child, id, path);
  };
  for (const g of parsed.groups) addGroup(g, null, '');
  addEntries(parsed.entries, null);
  return summary;
}
