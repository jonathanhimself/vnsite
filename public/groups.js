// Lógica pura del árbol de grupos de la libreta: sin DOM, para poder
// probarla con node --test. Los grupos son por usuario, con nombre libre y
// padre opcional: profundidad arbitraria (Francia > marketing >
// contabilidad > …). Las entradas cuelgan de un grupo o de ninguno.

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
  return groups
    .filter((g) => !excluded.has(g.id))
    .map((g) => ({ id: g.id, label: groupPath(groups, g.id) }))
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
    const total = (entriesByGroup.get(group.id) || []).length
      + (byParent.get(group.id) || []).reduce((n, g) => n + subtreeTotal(g), 0);
    return { group, children, entries: own, count, total };
  }
  function subtreeTotal(group) {
    return (entriesByGroup.get(group.id) || []).length
      + (byParent.get(group.id) || []).reduce((n, g) => n + subtreeTotal(g), 0);
  }

  const roots = (byParent.get(null) || []).map((g) => node(g, false)).filter(Boolean);
  const ungrouped = (entriesByGroup.get(null) || []).filter(entryMatches);
  return { roots, ungrouped };
}
