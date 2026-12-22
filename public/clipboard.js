// Lógica pura del portapapeles compartido y del diálogo de novedades.
// Sin DOM ni red: se puede probar con node --test (ver test/clipboard.test.js).
// El contenido del portapapeles nunca se registra en logs.

// Versión del anuncio de novedades. Al desplegar una novedad nueva, se
// cambia esta constante y cada usuario vuelve a ver el diálogo una vez.
export const WHATS_NEW_VERSION = '2026-12-libreta-importar-exportar';

// Tope defensivo: textos más largos no se sincronizan (evita colgar la
// sesión con un pegado gigante). 1 millón de caracteres sobra para texto.
export const MAX_CLIPBOARD_CHARS = 1_000_000;

export function normalizeClipboardText(text) {
  if (typeof text !== 'string') return null;
  if (text.length === 0 || text.length > MAX_CLIPBOARD_CHARS) return null;
  return text;
}

// ¿Hay que enviar este texto al equipo remoto? Solo si el usuario tiene el
// portapapeles compartido activado, la sesión admite entrada (no «solo
// ver») y el texto no es el último ya sincronizado (anti-bucle: lo que
// viene del remoto no se le devuelve).
export function shouldSendToRemote({ enabled, viewOnly, text, lastSynced }) {
  if (!enabled || viewOnly) return false;
  const normalized = normalizeClipboardText(text);
  if (normalized === null) return false;
  return normalized !== lastSynced;
}

// ¿Hay que entregar este texto del remoto al portapapeles local? Igual que
// arriba, pero «solo ver» no lo impide: recibir es salida, no entrada.
export function shouldReceiveFromRemote({ enabled, text, lastSynced }) {
  if (!enabled) return false;
  const normalized = normalizeClipboardText(text);
  if (normalized === null) return false;
  return normalized !== lastSynced;
}

// Atajo de pegado que interceptamos para sincronizar antes de que el
// equipo remoto reciba el Ctrl+V: Ctrl+V, Cmd+V (Mac) y Shift+Insert.
export function isPasteShortcut(event) {
  if (!event || event.altKey) return false;
  const key = String(event.key || '').toLowerCase();
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && key === 'v') return true;
  if (event.shiftKey && !event.ctrlKey && !event.metaKey && key === 'insert') return true;
  return false;
}

// Extrae el texto de un ClipboardData de IronRDP (items con mimeType/value).
export function extractRdpText(clipboardData) {
  try {
    const items = clipboardData && typeof clipboardData.items === 'function'
      ? clipboardData.items() : [];
    for (const item of items || []) {
      const mime = typeof item.mimeType === 'function' ? item.mimeType() : '';
      if (mime === 'text/plain' || mime.startsWith('text/plain;')) {
        const value = typeof item.value === 'function' ? item.value() : null;
        return normalizeClipboardText(typeof value === 'string' ? value : null);
      }
    }
  } catch { /* datos inesperados del canal cliprdr: se ignoran */ }
  return null;
}

// El diálogo de novedades se muestra si el usuario aún no ha visto esta
// versión (guardado en servidor; el respaldo local cubre fallos de red).
export function shouldShowWhatsNew({ seenVersion, localSeenVersion, version = WHATS_NEW_VERSION }) {
  return seenVersion !== version && localSeenVersion !== version;
}
