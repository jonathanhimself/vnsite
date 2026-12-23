import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROW_LIMIT, isLargeAddressBook, pageOf, groupCollapsed, buildTree,
} from '../public/groups.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');

test('pageOf: primeras 200 filas y resto con «Mostrar más»', () => {
  const list = Array.from({ length: 3634 }, (_, i) => i);
  const first = pageOf(list);
  assert.equal(first.items.length, ROW_LIMIT);
  assert.equal(first.remaining, 3634 - ROW_LIMIT);
  const more = pageOf(list, ROW_LIMIT * 2);
  assert.equal(more.items.length, ROW_LIMIT * 2);
  assert.equal(pageOf([1, 2]).remaining, 0);
});

test('libreta grande: grupos plegados por defecto, normal respeta preferencia', () => {
  assert.equal(isLargeAddressBook(3634), true);
  assert.equal(isLargeAddressBook(14), false);
  const collapsed = new Set([7]);
  const expanded = new Set([9]);
  // Normal: manda el conjunto de plegados guardado.
  assert.equal(groupCollapsed({ large: false, collapsed, expanded, groupId: 7 }), true);
  assert.equal(groupCollapsed({ large: false, collapsed, expanded, groupId: 9 }), false);
  // Grande: plegado salvo despliegue expreso.
  assert.equal(groupCollapsed({ large: true, collapsed, expanded, groupId: 7 }), true);
  assert.equal(groupCollapsed({ large: true, collapsed, expanded, groupId: 9 }), false);
  assert.equal(groupCollapsed({ large: true, collapsed, expanded, groupId: 1 }), true);
});

test('buildTree con miles de entradas: totales correctos y rápido', () => {
  const groups = [];
  const entries = [];
  for (let g = 1; g <= 778; g++) {
    groups.push({ id: g, name: `Grupo ${g}`, parentId: g > 10 ? Math.floor(g / 10) : null });
  }
  for (let e = 1; e <= 3634; e++) {
    entries.push({ id: e, name: `PC ${e}`, host: `10.0.${e % 250}.${e % 250}`, groupId: (e % 778) + 1 });
  }
  const t0 = Date.now();
  const { roots } = buildTree(groups, entries, 'PC 3634');
  assert.ok(Date.now() - t0 < 1000, 'filtrar en memoria debe ser rápido');
  assert.ok(roots.length >= 1);
  const all = buildTree(groups, entries);
  assert.equal(all.roots.reduce((n, r) => n + r.total, 0), 3634);
});

test('cliente: plegado no crea DOM, límite de filas e «Importando…»', () => {
  assert.ok(app.includes('if (collapsed) return wrap;'),
    'un grupo plegado no debe crear subgrupos ni filas');
  assert.ok(app.includes('Mostrar más (${remaining} restantes)'));
  assert.ok(app.includes("transferStatus('Importando…')"));
  assert.ok(app.includes('pageOf(matched, sidebarShown)'),
    'la columna lateral también limita tarjetas');
  assert.ok(app.includes("move.addEventListener('focus', fillMove)"),
    'las opciones de mover se crean al primer uso, no por fila');
});
