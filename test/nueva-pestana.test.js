import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');

test('el + de las pestañas limpia el formulario y enfoca la IP', () => {
  const start = app.indexOf("add.addEventListener('click'");
  const block = app.slice(start, app.indexOf('tabsEl.appendChild(add);', start));
  for (const field of ['host', 'username', 'password', 'key-text', 'key-passphrase']) {
    assert.ok(block.includes(`$('${field}').value = '';`), `${field} debe quedar vacío`);
  }
  assert.ok(block.includes("pendingKey = { key: '', passphrase: '' };"));
  assert.ok(block.includes("$('host').focus();"));
});
