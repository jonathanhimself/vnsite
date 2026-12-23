// Lógica pura del árbol de grupos de la libreta: sin DOM, para poder
// probarla con node --test. Los grupos son por usuario, con nombre libre y
// padre opcional: profundidad arbitraria (Francia > marketing >
// contabilidad > …). Las entradas cuelgan de un grupo o de ninguno.

// Libretas grandes (miles de ordenadores importados): el cliente no debe
// construir miles de nodos DOM de golpe. Estos límites son la lógica pura
// que usa el pintado perezoso de app.js.
export const ROW_LIMIT = 200;
export const LARGE_ADDRESS_BOOK = 500;
export function isLargeAddressBook(entryCount) {
  return entryCount > LARGE_ADDRESS_BOOK;
}
// Primera página visible de una lista y cuántos quedan por mostrar.
export function pageOf(list, shown = ROW_LIMIT) {
  const limit = Math.max(ROW_LIMIT, shown);
  return { items: list.slice(0, limit), remaining: Math.max(0, list.length - limit) };
}
// ¿Grupo plegado? En libreta normal manda la preferencia guardada de
// plegados; en libreta grande, plegado por defecto y solo se despliega
// lo que el usuario abrió expresamente.
export function groupCollapsed({ large, collapsed, expanded, groupId }) {
  return large ? !expanded.has(groupId) : collapsed.has(groupId);
}

export function groupPath(groups, groupId) {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const parts = [];
  let cur = byId.get(groupId);
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    parts.unshift(cur.name);
    cur = cur.parentId ? byId.get(cur.parentId) : null;
  }
  return parts.join(' / ');
}

// Opciones para un <select> de grupo: «Sin grupo» + cada grupo con su ruta
// completa, ordenados por ruta. excludeId retira un grupo y sus
// descendientes (al mover un grupo, no puede ir dentro de sí mismo).
export function groupOptions(groups, excludeId = null) {
  const excluded = new Set();
  if (excludeId) {
    const children = new Map();
    for (const g of groups) {
      if (!children.has(g.parentId)) children.set(g.parentId, []);
      children.get(g.parentId).push(g.id);
    }
    const stack = [excludeId];
    while (stack.length) {
      const id = stack.pop();
      if (excluded.has(id)) continue;
      excluded.add(id);
      stack.push(...(children.get(id) || []));
    }
  }
  const byId = new Map(groups.map((g) => [g.id, g]));
  const pathCache = new Map();
  const pathOf = (g) => {
    if (pathCache.has(g.id)) return pathCache.get(g.id);
    const parent = g.parentId ? byId.get(g.parentId) : null;
    const label = parent ? `${pathOf(parent)} / ${g.name}` : g.name;
    pathCache.set(g.id, label);
    return label;
  };
  return groups
    .filter((g) => !excluded.has(g.id))
    .map((g) => ({ id: g.id, label: pathOf(g) }))
    .sort((a, b) => a.label.localeCompare(b.label, 'es', { sensitivity: 'base' }));
}

// Árbol para pintar: nodos {group, children, entries} ordenados por nombre,
// más las entradas sin grupo. Con filtro de texto, un grupo se muestra si su
// nombre o alguna entrada de su subárbol coincide; las entradas mostradas
// son las que coinciden (o todas si el nombre del grupo coincide).
export function buildTree(groups, entries, filter = '') {
  const q = filter.trim().toLowerCase();
  const byParent = new Map();
  for (const g of groups) {
    const key = g.parentId ?? null;
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(g);
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  }
  const entriesByGroup = new Map();
  for (const e of entries) {
    const key = e.groupId ?? null;
    if (!entriesByGroup.has(key)) entriesByGroup.set(key, []);
    entriesByGroup.get(key).push(e);
  }
  const entryMatches = (e) => !q
    || e.name.toLowerCase().includes(q)
    || e.host.toLowerCase().includes(q)
    || (e.username || '').toLowerCase().includes(q);

  function node(group, ancestorMatched) {
    const selfMatched = ancestorMatched || (!!q && group.name.toLowerCase().includes(q));
    const own = (entriesByGroup.get(group.id) || [])
      .filter((e) => selfMatched || entryMatches(e));
    const children = (byParent.get(group.id) || [])
      .map((g) => node(g, selfMatched))
      .filter(Boolean);
    if (q && !selfMatched && own.length === 0 && children.length === 0) return null;
    const count = own.length + children.reduce((n, c) => n + c.count, 0);
    return { group, children, entries: own, count, total: subtreeTotal(group) };
  }
  const totalCache = new Map();
  function subtreeTotal(group) {
    if (totalCache.has(group.id)) return totalCache.get(group.id);
    const total = (entriesByGroup.get(group.id) || []).length
      + (byParent.get(group.id) || []).reduce((n, g) => n + subtreeTotal(g), 0);
    totalCache.set(group.id, total);
    return total;
  }

  const roots = (byParent.get(null) || []).map((g) => node(g, false)).filter(Boolean);
  const ungrouped = (entriesByGroup.get(null) || []).filter(entryMatches);
  return { roots, ungrouped };
}
