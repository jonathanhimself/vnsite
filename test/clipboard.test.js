import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WHATS_NEW_VERSION, MAX_CLIPBOARD_CHARS, normalizeClipboardText,
  shouldSendToRemote, shouldReceiveFromRemote, isPasteShortcut,
  extractRdpText, shouldShowWhatsNew,
} from '../public/clipboard.js';

test('normalizeClipboardText acepta texto y rechaza vacío, no-texto y gigantes', () => {
  assert.equal(normalizeClipboardText('hola'), 'hola');
  assert.equal(normalizeClipboardText(''), null);
  assert.equal(normalizeClipboardText(null), null);
  assert.equal(normalizeClipboardText(42), null);
  assert.equal(normalizeClipboardText('x'.repeat(MAX_CLIPBOARD_CHARS + 1)), null);
  assert.equal(normalizeClipboardText('x'.repeat(MAX_CLIPBOARD_CHARS)).length, MAX_CLIPBOARD_CHARS);
});

test('shouldSendToRemote respeta casilla, solo-ver y anti-bucle', () => {
  const base = { enabled: true, viewOnly: false, text: 'hola', lastSynced: null };
  assert.equal(shouldSendToRemote(base), true);
  assert.equal(shouldSendToRemote({ ...base, enabled: false }), false);
  assert.equal(shouldSendToRemote({ ...base, viewOnly: true }), false);
  assert.equal(shouldSendToRemote({ ...base, lastSynced: 'hola' }), false);
  assert.equal(shouldSendToRemote({ ...base, text: '' }), false);
});

test('shouldReceiveFromRemote respeta casilla y anti-bucle', () => {
  const base = { enabled: true, text: 'desde el remoto', lastSynced: null };
  assert.equal(shouldReceiveFromRemote(base), true);
  assert.equal(shouldReceiveFromRemote({ ...base, enabled: false }), false);
  assert.equal(shouldReceiveFromRemote({ ...base, lastSynced: 'desde el remoto' }), false);
});

test('isPasteShortcut detecta Ctrl+V, Cmd+V y Shift+Insert, y nada más', () => {
  assert.equal(isPasteShortcut({ ctrlKey: true, key: 'v' }), true);
  assert.equal(isPasteShortcut({ ctrlKey: true, key: 'V' }), true);
  assert.equal(isPasteShortcut({ metaKey: true, key: 'v' }), true);
  assert.equal(isPasteShortcut({ shiftKey: true, key: 'Insert' }), true);
  assert.equal(isPasteShortcut({ key: 'v' }), false);
  assert.equal(isPasteShortcut({ ctrlKey: true, key: 'c' }), false);
  assert.equal(isPasteShortcut({ ctrlKey: true, shiftKey: true, key: 'v' }), false);
  assert.equal(isPasteShortcut({ ctrlKey: true, altKey: true, key: 'v' }), false);
  assert.equal(isPasteShortcut(null), false);
});

test('extractRdpText saca el text/plain de un ClipboardData de IronRDP', () => {
  const item = (mime, value) => ({ mimeType: () => mime, value: () => value });
  assert.equal(extractRdpText({ items: () => [item('text/plain', 'hola RDP')] }), 'hola RDP');
  assert.equal(extractRdpText({ items: () => [item('text/plain;charset=utf-8', 'con charset')] }), 'con charset');
  assert.equal(extractRdpText({ items: () => [item('image/png', '...')] }), null);
  assert.equal(extractRdpText({ items: () => [] }), null);
  assert.equal(extractRdpText(null), null);
  assert.equal(extractRdpText({ items: () => { throw new Error('boom'); } }), null);
});

test('shouldShowWhatsNew solo si no se ha visto esta versión', () => {
  assert.equal(shouldShowWhatsNew({ seenVersion: '', localSeenVersion: '' }), true);
  assert.equal(shouldShowWhatsNew({ seenVersion: '2025-01-otra', localSeenVersion: '' }), true);
  assert.equal(shouldShowWhatsNew({ seenVersion: WHATS_NEW_VERSION, localSeenVersion: '' }), false);
  assert.equal(shouldShowWhatsNew({ seenVersion: '', localSeenVersion: WHATS_NEW_VERSION }), false);
});
