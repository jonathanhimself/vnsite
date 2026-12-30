// RDP Display Control requiere ancho par y dimensiones entre 200 y 8192.
// Medimos el área visible, no la ventana completa (barra y libreta excluidas).
export function rdpViewportSize(width, height, pixelRatio = 1) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const ratio = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1;
  const scale = Math.min(ratio, 8192 / width, 8192 / height);
  return {
    width: Math.max(200, Math.floor(width * scale / 2) * 2),
    height: Math.max(200, Math.floor(height * scale)),
  };
}

const same = (a, b) => !!a && !!b && a.width === b.width && a.height === b.height;

// La API WASM encola el resize pero no confirma que el servidor lo acepte.
// Esperamos el cambio del framebuffer; un número limitado de reintentos
// cubre la negociación tardía de Display Control sin saturar al servidor.
export function createRdpResizeController({ target, current, allowed, request, onUnavailable = () => {},
  debounceMs = 250, retryMs = 2500, maxAttempts = 3,
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null, pending = null, failed = null, attempts = 0;
  function clear() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }
  function pause() {
    clear(); pending = null; failed = null; attempts = 0;
  }
  function later(fn, delay) {
    clear();
    timer = setTimer(() => { timer = null; fn(); }, delay);
  }
  function send() {
    if (!allowed()) { pause(); return; }
    const size = target();
    if (!size || same(size, current())) { pause(); onUnavailable(false); return; }
    if (same(size, failed)) return;
    if (!same(size, pending)) { pending = size; attempts = 0; }
    if (attempts >= maxAttempts) {
      failed = pending; pending = null; attempts = 0;
      onUnavailable(true); return;
    }
    attempts++;
    try { request(size); } catch { /* el siguiente intento cubre errores transitorios */ }
    later(send, retryMs);
  }
  function schedule() {
    if (!allowed()) { pause(); return; }
    const size = target();
    if (!size) return;
    if (pending) return; // no enviar otra geometría hasta confirmar o agotar el intervalo
    if (same(size, current())) { pause(); onUnavailable(false); return; }
    if (same(size, failed)) return;
    if (failed) { failed = null; onUnavailable(false); }
    later(send, debounceMs);
  }
  function framebufferChanged() {
    if (!allowed()) { pause(); return; }
    if (same(pending, current())) {
      pause(); onUnavailable(false);
    }
    schedule();
  }
  return { schedule, pause, framebufferChanged };
}
