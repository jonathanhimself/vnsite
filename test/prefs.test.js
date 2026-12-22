import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// BD efímera en un temporal: db.js lee VNSITE_DATA_DIR al importarse.
process.env.VNSITE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vnsite-test-'));
process.env.VNSITE_ADMIN_USER = 'admin';
process.env.VNSITE_ADMIN_PASSWORD = 'clave-de-prueba-123';
const { q } = await import('../db.js');

test('preferencias por defecto: portapapeles activado, novedades sin ver', () => {
  const admin = q.userByName('admin');
  assert.deepEqual(q.getPrefs(admin.id), { shareClipboard: true, whatsNewSeen: '' });
});

test('setPrefs guarda y getPrefs recupera, por usuario', () => {
  const admin = q.userByName('admin');
  q.setPrefs(admin.id, { shareClipboard: false, whatsNewSeen: '2026-12-portapapeles' });
  assert.deepEqual(q.getPrefs(admin.id),
    { shareClipboard: false, whatsNewSeen: '2026-12-portapapeles' });
  // Actualizar de nuevo no duplica ni pierde el otro campo si se pasa entero.
  q.setPrefs(admin.id, { shareClipboard: true, whatsNewSeen: '2026-12-portapapeles' });
  assert.deepEqual(q.getPrefs(admin.id),
    { shareClipboard: true, whatsNewSeen: '2026-12-portapapeles' });
});
