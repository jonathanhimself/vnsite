import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { rdpViewportSize, createRdpResizeController } from '../public/rdp-resize.js';

test('viewport: real dimensions, even width, HiDPI and bounded RDP sizes', () => {
  assert.deepEqual(rdpViewportSize(1641, 900), { width: 1640, height: 900 });
  assert.deepEqual(rdpViewportSize(1920, 1080), { width: 1920, height: 1080 });
  assert.deepEqual(rdpViewportSize(1920, 1080, 2), { width: 3840, height: 2160 });
  assert.deepEqual(rdpViewportSize(10000, 5000), { width: 8192, height: 4096 });
  assert.deepEqual(rdpViewportSize(100, 100), { width: 200, height: 200 });
  assert.equal(rdpViewportSize(0, 1080), null);
  assert.equal(rdpViewportSize(NaN, 1080), null);
});

function fixture() {
  let now = 0, id = 0;
  const timers = new Map(), requests = [], unavailable = [];
  const state = { allowed: true, target: { width: 1600, height: 900 }, current: { width: 1280, height: 720 } };
  const controller = createRdpResizeController({
    target: () => state.target, current: () => state.current, allowed: () => state.allowed,
    request: (size) => requests.push(size), onUnavailable: (v) => unavailable.push(v),
    setTimer: (fn, delay) => { timers.set(++id, { fn, at: now + delay }); return id; },
    clearTimer: (key) => timers.delete(key), debounceMs: 250, retryMs: 2500, maxAttempts: 3,
  });
  function advance(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      timers.delete(next[0]); now = next[1].at; next[1].fn();
    }
    now = end;
  }
  return { state, controller, requests, unavailable, advance };
}

test('resize is debounced, fullscreen changes target, confirmed framebuffer stops retries', () => {
  const f = fixture();
  f.controller.schedule(); f.advance(100);
  f.state.target = { width: 1920, height: 1080 }; f.controller.schedule();
  f.advance(249); assert.equal(f.requests.length, 0);
  f.advance(1); assert.deepEqual(f.requests, [f.state.target]);
  f.state.current = f.state.target; f.controller.framebufferChanged();
  f.advance(10000); assert.equal(f.requests.length, 1);
  f.state.target = { width: 1600, height: 900 }; f.controller.schedule(); f.advance(250);
  assert.deepEqual(f.requests[1], f.state.target);
});

test('toggle off or inactive session cancels pending requests; reenable fits immediately', () => {
  const f = fixture(); f.controller.schedule(); f.state.allowed = false; f.controller.pause();
  f.advance(10000); assert.equal(f.requests.length, 0);
  f.state.allowed = true; f.controller.schedule(); f.advance(250);
  assert.equal(f.requests.length, 1);
  f.state.allowed = false; f.controller.pause(); f.advance(10000);
  assert.equal(f.requests.length, 1);
  f.state.allowed = true; f.controller.schedule(); f.advance(250);
  assert.equal(f.requests.length, 2);
});

test('unsupported/late Display Control retries at bounded intervals; new target can retry', () => {
  const f = fixture(); f.controller.schedule(); f.advance(10000);
  assert.equal(f.requests.length, 3); assert.equal(f.unavailable.at(-1), true);
  f.controller.schedule(); f.advance(10000); assert.equal(f.requests.length, 3);
  f.state.target = { width: 1920, height: 1080 }; f.controller.schedule(); f.advance(250);
  assert.equal(f.requests.length, 4); assert.deepEqual(f.requests[3], f.state.target);
  assert.equal(f.unavailable.at(-1), false);
});

test('latest size is queued while a resize is unconfirmed', () => {
  const f = fixture(); f.controller.schedule(); f.advance(250);
  const first = f.requests[0]; f.state.target = { width: 1920, height: 1080 };
  f.controller.schedule(); f.advance(500); assert.equal(f.requests.length, 1);
  f.state.current = first; f.controller.framebufferChanged(); f.advance(250);
  assert.deepEqual(f.requests[1], f.state.target);
});

test('RDP integration enables the channel, observes the framebuffer and exposes both buttons', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(app, /new mod\.Extension\('display_control', true\)/);
  assert.match(app, /session\.rdp\.resize\(width, height\)/);
  assert.match(app, /new ResizeObserver\(\(\) => active\(\)\?\.resizeController\?\.schedule\(\)\)\.observe\(\$\('screen-wrap'\)\)/);
  assert.match(app, /attributeFilter: \['width', 'height'\]/);
  assert.match(app, /addEventListener\('fullscreenchange'/);
  for (const id of ['rdp-auto-resize', 'rdp-auto-resize-fullscreen']) {
    assert.match(html, new RegExp(`<button id="${id}"[^>]*aria-pressed="false"`));
    assert.ok(app.includes(`$('${id}').addEventListener('click', toggleRdpResize)`));
  }
});
