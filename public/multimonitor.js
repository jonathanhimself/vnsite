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
export function normalizeMonitors(list) {
  const monitors = (Array.isArray(list) ? list : [])
    .map((m) => ({
      left: int(m && m.left), top: int(m && m.top),
      width: int(m && m.width), height: int(m && m.height),
      scale: Number(m && m.scale) > 0 ? Number(m.scale) : 1,
      primary: !!(m && m.primary),
      name: String((m && m.name) || ''),
    }))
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
