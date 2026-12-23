import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeMonitors, unionRect, monitorLayoutArray, wideDesktopSize, monitorAt,
  mapPointerToCanvas, formatSpikeError,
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

test('normalizeMonitors convierte CSS a físico con physical:false y DPI', () => {
  const list = normalizeMonitors([
    { left: 0, top: 0, width: 1536, height: 864, scale: 1.25, physical: false, primary: true },
    { left: 1536, top: 0, width: 1920, height: 1080, scale: 1, physical: false },
  ]);
  assert.deepEqual(list.map((m) => [m.left, m.width, m.height]),
    [[0, 1920, 1080], [1536, 1920, 1080]]);
  // physical:true (Tauri/GTK) no se toca aunque la escala no sea 1.
  const phys = normalizeMonitors([
    { left: 0, top: 0, width: 2560, height: 1440, scale: 1.25, physical: true, primary: true },
  ]);
  assert.equal(phys[0].width, 2560);
});

test('mapPointerToCanvas: fill sin desplazamiento, contain con bandas', () => {
  const rect = { left: 0, top: 0, width: 4096, height: 1152 };
  // Span 5120x1440 en ventana CSS 4096x1152 (DPR 1,25): esquinas exactas.
  assert.deepEqual(mapPointerToCanvas(0, 0, rect, 5120, 1440, 'fill'), { x: 0, y: 0 });
  assert.deepEqual(mapPointerToCanvas(4095, 1151, rect, 5120, 1440, 'fill'), { x: 5119, y: 1439 });
  assert.deepEqual(mapPointerToCanvas(2048, 576, rect, 5120, 1440, 'fill'), { x: 2560, y: 720 });
  // Contain: canvas 1920x1080 en rect 1000x1000, bandas arriba/abajo.
  const sq = { left: 100, top: 50, width: 1000, height: 1000 };
  assert.deepEqual(mapPointerToCanvas(100, 50 + 219, sq, 1920, 1080), { x: 0, y: 0 });
  assert.deepEqual(mapPointerToCanvas(600, 550, sq, 1920, 1080), { x: 960, y: 540 });
});

test('formatSpikeError nunca devuelve [object Object]', () => {
  const iron = { kind: () => 6, backtrace: () => 'bt-line' };
  assert.equal(formatSpikeError(iron), 'kind=6 · backtrace=bt-line');
  assert.equal(formatSpikeError(new Error('boom')), 'boom');
  assert.match(formatSpikeError({}), /objeto sin mensaje/);
  assert.equal(formatSpikeError('texto'), 'texto');
  assert.equal(formatSpikeError(null), 'null');
});
