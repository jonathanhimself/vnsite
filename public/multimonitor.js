// Lógica pura del spike multimonitor RDP: geometría de pantallas locales
// y layout para la extensión `monitor_layout` de IronRDP.
// Sin DOM ni red: se puede probar con node --test.
//
// Un monitor local: { left, top, width, height, scale, primary, name }
// en píxeles físicos y coordenadas del escritorio virtual local.
//
// El layout RDP (Client Monitor Data, MS-RDPBCGR 2.2.1.3.6) declara cada
// monitor con left/top/right/bottom INCLUSIVOS y exactamente un primario
// en (0,0). El paquete oficial de Devolutions lo pasa a IronRDP como una
// extensión `monitor_layout` con un array plano de enteros, cinco por
// monitor: [left, top, right, bottom, primary]. Aquí hacemos lo mismo.

export const MAX_MONITORS = 16;

const int = (v) => Math.round(Number(v) || 0);

// Normaliza la lista que venga de cualquier carcasa (GTK, Tauri, web):
// descarta entradas sin tamaño, limita a 16 y garantiza un primario.
// Todo queda en píxeles FÍSICOS: Tauri y GTK ya entregan físico
// (physical:true); la web (getScreenDetails) entrega píxeles CSS, así
// que con physical:false se multiplica geometría y posición por la
// escala/DPI de cada pantalla. El layout RDP y el canvas van en físico.
export function normalizeMonitors(list) {
  const monitors = (Array.isArray(list) ? list : [])
    .map((m) => {
      const scale = Number(m && m.scale) > 0 ? Number(m.scale) : 1;
      const k = m && m.physical === false ? scale : 1;
      return {
        left: int((m && m.left) * k), top: int((m && m.top) * k),
        width: int((m && m.width) * k), height: int((m && m.height) * k),
        scale,
        primary: !!(m && m.primary),
        name: String((m && m.name) || ''),
      };
    })
    .filter((m) => m.width >= 200 && m.height >= 200)
    .slice(0, MAX_MONITORS);
  if (monitors.length && !monitors.some((m) => m.primary)) {
    // Sin primario declarado: el que contenga el origen, o el primero.
    const atOrigin = monitors.find((m) => m.left <= 0 && m.top <= 0
      && m.left + m.width > 0 && m.top + m.height > 0);
    (atOrigin || monitors[0]).primary = true;
  }
  let seenPrimary = false;
  for (const m of monitors) {
    if (m.primary && seenPrimary) m.primary = false;
    if (m.primary) seenPrimary = true;
  }
  return monitors;
}

// Rectángulo unión de todas las pantallas (para abarcarlas con la ventana
// y para el escritorio ancho único).
export function unionRect(monitors) {
  if (!monitors.length) return null;
  const left = Math.min(...monitors.map((m) => m.left));
  const top = Math.min(...monitors.map((m) => m.top));
  const right = Math.max(...monitors.map((m) => m.left + m.width));
  const bottom = Math.max(...monitors.map((m) => m.top + m.height));
  return { left, top, width: right - left, height: bottom - top };
}

// Array plano para Extension('monitor_layout', ...): primario trasladado
// a (0,0), right/bottom inclusivos, ancho par (Display Control lo exige).
export function monitorLayoutArray(monitors) {
  const list = normalizeMonitors(monitors);
  if (!list.length) return [];
  const primary = list.find((m) => m.primary) || list[0];
  const out = [];
  for (const m of list) {
    const left = m.left - primary.left;
    const top = m.top - primary.top;
    const width = m.width - (m.width % 2);
    out.push(left, top, left + width - 1, top + m.height - 1, m.primary ? 1 : 0);
  }
  return out;
}

// Tamaño del escritorio ancho único (plan B con resize()): la unión,
// con ancho par y dentro de los límites de Display Control (200..8192).
export function wideDesktopSize(monitors) {
  const u = unionRect(normalizeMonitors(monitors));
  if (!u) return null;
  const clamp = (v) => Math.max(200, Math.min(8192, v));
  const width = clamp(u.width - (u.width % 2));
  return { width, height: clamp(u.height) };
}

// Monitor que contiene un punto (p. ej. el centro de la ventana), o el
// primario si el punto cae en un hueco entre pantallas.
export function monitorAt(monitors, x, y) {
  const list = normalizeMonitors(monitors);
  return list.find((m) => x >= m.left && x < m.left + m.width
    && y >= m.top && y < m.top + m.height)
    || list.find((m) => m.primary) || list[0] || null;
}

export function describeMonitors(monitors) {
  return normalizeMonitors(monitors)
    .map((m) => `${m.width}×${m.height}@${m.left},${m.top}`
      + `${m.scale !== 1 ? ` ×${m.scale}` : ''}${m.primary ? ' (primaria)' : ''}`)
    .join(' · ');
}

// Mapeo ratón -> píxeles del canvas. Con object-fit:contain hay bandas
// que corregir; en modo span el canvas se estira a llenar (fill) y el
// mapeo es proporcional directo, sin desplazamiento. Función pura para
// poder probarla: rect es el getBoundingClientRect del canvas (CSS px).
export function mapPointerToCanvas(clientX, clientY, rect, canvasWidth, canvasHeight, fit = 'contain') {
  if (!rect || rect.width <= 0 || rect.height <= 0 || canvasWidth <= 0 || canvasHeight <= 0) {
    return { x: 0, y: 0 };
  }
  let scaleX; let scaleY; let ox = 0; let oy = 0;
  if (fit === 'fill') {
    scaleX = rect.width / canvasWidth;
    scaleY = rect.height / canvasHeight;
  } else {
    scaleX = scaleY = Math.min(rect.width / canvasWidth, rect.height / canvasHeight);
    ox = (rect.width - canvasWidth * scaleX) / 2;
    oy = (rect.height - canvasHeight * scaleY) / 2;
  }
  return {
    x: Math.max(0, Math.min(canvasWidth - 1, Math.round((clientX - rect.left - ox) / scaleX))),
    y: Math.max(0, Math.min(canvasHeight - 1, Math.round((clientY - rect.top - oy) / scaleY))),
  };
}

// Descripción completa de un error para el registro del spike: nunca
// «[object Object]». IronRDP WASM lanza IronError con kind() y
// backtrace(); el resto cae a message/name/JSON/String según haya.
export function formatSpikeError(err) {
  if (err === null || err === undefined || typeof err !== 'object') return String(err);
  const parts = [];
  try {
    if (typeof err.kind === 'function') parts.push(`kind=${err.kind()}`);
  } catch { /* objeto liberado */ }
  try {
    if (typeof err.backtrace === 'function') {
      const bt = err.backtrace();
      if (bt) parts.push(`backtrace=${bt}`);
    }
  } catch { /* objeto liberado */ }
  if (err.message) parts.push(String(err.message));
  else if (err.name && err.name !== 'Object') parts.push(String(err.name));
  if (!parts.length) {
    try {
      const json = JSON.stringify(err);
      if (json && json !== '{}') parts.push(json);
    } catch { /* circular */ }
  }
  if (!parts.length) {
    const text = String(err);
    parts.push(text === '[object Object]'
      ? `objeto sin mensaje (claves: ${Object.keys(err).join(', ') || 'ninguna'})`
      : text);
  }
  return parts.join(' · ');
}
