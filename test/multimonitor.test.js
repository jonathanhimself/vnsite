import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeMonitors, unionRect, monitorLayoutArray, wideDesktopSize, monitorAt,
} from '../public/multimonitor.js';

const two = [
  { left: 0, top: 0, width: 1920, height: 1080, scale: 1, primary: true },
  { left: 1920, top: 0, width: 2560, height: 1440, scale: 1.25, primary: false },
];

test('normalizeMonitors descarta inválidos y garantiza un primario', () => {
  const list = normalizeMonitors([
    { left: 0, top: 0, width: 0, height: 0 },
    { left: -1920, top: 0, width: 1920, height: 1080 },
    { left: 0, top: 0, width: 1920, height: 1080 },
  ]);
  assert.equal(list.length, 2);
  assert.equal(list.filter((m) => m.primary).length, 1);
  assert.equal(list[1].primary, true); // el que contiene el origen
});

test('unionRect abarca todas las pantallas, también con negativos', () => {
  assert.deepEqual(unionRect(two), { left: 0, top: 0, width: 4480, height: 1440 });
  assert.deepEqual(unionRect([
    { left: -1280, top: -200, width: 1280, height: 1024, primary: false },
    { left: 0, top: 0, width: 1920, height: 1080, primary: true },
  ]), { left: -1280, top: -200, width: 3200, height: 1280 });
  assert.equal(unionRect([]), null);
});

test('monitorLayoutArray: primario en (0,0), right/bottom inclusivos', () => {
  assert.deepEqual(monitorLayoutArray(two), [
    0, 0, 1919, 1079, 1,
    1920, 0, 4479, 1439, 0,
  ]);
  // Primario a la derecha: se traslada todo para que quede en el origen.
  assert.deepEqual(monitorLayoutArray([
    { left: 0, top: 0, width: 1280, height: 1024, primary: false },
    { left: 1280, top: 0, width: 1920, height: 1080, primary: true },
  ]), [
    -1280, 0, -1, 1023, 0,
    0, 0, 1919, 1079, 1,
  ]);
  // Ancho impar se recorta a par.
  assert.deepEqual(monitorLayoutArray([
    { left: 0, top: 0, width: 1365, height: 768, primary: true },
  ]), [0, 0, 1363, 767, 1]);
});

test('wideDesktopSize: unión con ancho par y límites de Display Control', () => {
  assert.deepEqual(wideDesktopSize(two), { width: 4480, height: 1440 });
  assert.deepEqual(wideDesktopSize([
    { left: 0, top: 0, width: 5000, height: 1080, primary: true },
    { left: 5000, top: 0, width: 5000, height: 1080, primary: false },
  ]), { width: 8192, height: 1080 });
});

test('monitorAt encuentra la pantalla del punto o cae a la primaria', () => {
  assert.equal(monitorAt(two, 2000, 100).width, 2560);
  assert.equal(monitorAt(two, 100, 5000).primary, true);
});
