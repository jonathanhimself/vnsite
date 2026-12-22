// Exportar/importar la libreta de direcciones en JSON.
//
// Formato versionado y legible, con los grupos anidados como en la app:
//   { format: 'vnsite-address-book', version: 1, exportedAt,
//     groups: [{ name, groups: [...], entries: [...] }],
//     entries: [ordenadores sin grupo] }
//
// Seguridad: las contraseñas y claves SSH guardadas NUNCA salen en el
// archivo, ni en claro ni cifradas con la clave de esta instalación (esa
// clave no existe en otra instalación, así que no sería portable). Solo
// se marca hasPassword/hasSshKey para que al importar sepas qué PCs
// tenían secreto guardado y hay que volver a introducirlo. Al importar
// también se ignoran campos de secreto que vengan en el archivo.

export const ADDRESS_BOOK_FORMAT = 'vnsite-address-book';
export const ADDRESS_BOOK_VERSION = 1;

const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const norm = (v) => clean(v, 300).toLocaleLowerCase('es');

function exportEntry(e) {
  return {
    name: e.name,
    protocol: e.protocol,
    host: e.host,
    port: e.port,
    username: e.username || '',
    favorite: !!e.favorite,
    hasPassword: !!(e.hasPassword ?? e.has_password),
    hasSshKey: !!(e.hasSshKey ?? e.has_key),
  };
}

// groups: [{id,name,parentId}] · entries: [{...,groupId}] (forma de la API).
export function buildExport(groups, entries, exportedAt = new Date().toISOString()) {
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
      entries: (byGroup.get(g.id) || []).slice().sort(sortByName).map(exportEntry),
    };
  };
  return {
    format: ADDRESS_BOOK_FORMAT,
    version: ADDRESS_BOOK_VERSION,
    exportedAt,
    groups: (byParent.get(null) || []).slice().sort(sortByName).map((g) => node(g, new Set())),
    entries: (byGroup.get(null) || []).slice().sort(sortByName).map(exportEntry),
  };
}

export class AddressBookImportError extends Error {}

function validEntry(raw, where) {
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
  // password/sshKey que vengan en el archivo se ignoran a propósito.
  return { name, protocol, host, port, username: clean(raw.username, 120), favorite: raw.favorite ? 1 : 0 };
}

function validGroup(raw, where, depth) {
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
    groups: groups.map((g, i) => validGroup(g, `Grupo «${name}»`, depth + 1)),
    entries: entries.map((e) => validEntry(e, `Grupo «${name}»`)),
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
  return {
    groups: groups.map((g) => validGroup(g, 'Libreta', 0)),
    entries: entries.map((e) => validEntry(e, 'Libreta')),
  };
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
