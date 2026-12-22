// Exportación cifrada de la libreta y guardado eligiendo carpeta.
//
// Formato cifrado (version 2): el JSON de la libreta con contraseñas va
// dentro de un sobre AES-256-GCM cuya clave se deriva de una frase de
// paso con PBKDF2-HMAC-SHA256 (600.000 iteraciones, sal aleatoria).
// El mismo formato lo produce y lo lee el servidor (address-book-
// transfer.js) para cuando el navegador no tiene WebCrypto, p. ej. la
// web servida por HTTP en una IP interna, que no es contexto seguro.
//
// La frase de paso nunca se guarda ni se registra.

export const ENCRYPTED_VERSION = 2;
export const PBKDF2_ITERATIONS = 600000;

const b64encode = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const b64decode = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export function isEncryptedExport(data) {
  return !!data && typeof data === 'object'
    && data.format === 'vnsite-address-book'
    && data.encrypted === true
    && typeof data.payload === 'string'
    && !!data.encryption;
}

export function hasWebCrypto(env = globalThis) {
  return !!env.crypto?.subtle && typeof env.crypto.getRandomValues === 'function';
}

async function deriveKey(passphrase, salt, iterations, subtle) {
  const material = await subtle.importKey(
    'raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// plain: objeto libreta v1 con secretos. Devuelve el sobre cifrado v2.
export async function encryptAddressBook(plain, passphrase, env = globalThis) {
  if (!hasWebCrypto(env)) throw new Error('WebCrypto no disponible en este navegador');
  const subtle = env.crypto.subtle;
  const salt = env.crypto.getRandomValues(new Uint8Array(16));
  const iv = env.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS, subtle);
  const ciphertext = await subtle.encrypt(
    { name: 'AES-GCM', iv }, key,
    new TextEncoder().encode(JSON.stringify(plain)));
  return {
    format: 'vnsite-address-book',
    version: ENCRYPTED_VERSION,
    encrypted: true,
    exportedAt: plain.exportedAt || new Date().toISOString(),
    encryption: {
      algorithm: 'AES-GCM',
      kdf: 'PBKDF2',
      hash: 'SHA-256',
      iterations: PBKDF2_ITERATIONS,
      salt: b64encode(salt),
      iv: b64encode(iv),
    },
    payload: b64encode(ciphertext),
  };
}

// Frase incorrecta o archivo alterado: AES-GCM no autentica y se lanza
// un error claro, sin tocar la libreta.
export async function decryptAddressBook(envelope, passphrase, env = globalThis) {
  if (!isEncryptedExport(envelope)) throw new Error('El archivo no es una libreta cifrada de vnsite');
  if (!hasWebCrypto(env)) throw new Error('WebCrypto no disponible en este navegador');
  const enc = envelope.encryption;
  const iterations = Number(enc.iterations);
  if (enc.algorithm !== 'AES-GCM' || enc.kdf !== 'PBKDF2' || enc.hash !== 'SHA-256'
      || !Number.isInteger(iterations) || iterations < 100000 || iterations > 2000000) {
    throw new Error('Parámetros de cifrado no soportados en el archivo');
  }
  const subtle = env.crypto.subtle;
  const key = await deriveKey(passphrase, b64decode(enc.salt), iterations, subtle);
  let plainBytes;
  try {
    plainBytes = await subtle.decrypt(
      { name: 'AES-GCM', iv: b64decode(enc.iv) }, key, b64decode(envelope.payload));
  } catch {
    throw new Error('Frase de paso incorrecta o archivo dañado; no se ha importado nada');
  }
  try {
    return JSON.parse(new TextDecoder().decode(plainBytes));
  } catch {
    throw new Error('El contenido descifrado no es una libreta válida; no se ha importado nada');
  }
}

// ---------- Guardar eligiendo carpeta ----------
// Tres caminos, en orden:
// 1. App GTK: puente JS->Python (window.webkit.messageHandlers) que abre
//    siempre el diálogo nativo de guardar. No dependemos de que la
//    descarga de un blob dispare download-started en WebKitGTK, que es
//    justo lo que fallaba: el clic en el enlace blob ni llegaba ahí.
// 2. Web con File System Access API (Chrome/Edge en contexto seguro):
//    showSaveFilePicker. En HTTP sobre IP interna no existe, porque no
//    es contexto seguro, y tampoco en Firefox/Safari.
// 3. Descarga normal a la carpeta de descargas, avisando de ello.

export function hasNativeSave(env = globalThis) {
  return typeof env.webkit?.messageHandlers?.vnsiteSaveFile?.postMessage === 'function';
}

export function saveCapability(env = globalThis) {
  if (hasNativeSave(env)) return 'native';
  if (typeof env.showSaveFilePicker === 'function') return 'picker';
  return 'download';
}

// Pide a la app GTK que abra su diálogo de guardar y escriba el archivo.
// Resuelve con {status:'saved', name} y rechaza con AbortError si el
// usuario cancela el diálogo nativo.
export function saveViaNative(text, filename, env = globalThis) {
  return new Promise((resolve, reject) => {
    const onResult = (event) => {
      env.removeEventListener('vnsite-save-result', onResult);
      const detail = event.detail || {};
      if (detail.status === 'saved') resolve(detail);
      else if (detail.status === 'cancelled') {
        const err = new Error('Exportación cancelada');
        err.name = 'AbortError';
        reject(err);
      } else reject(new Error(detail.message || 'No se pudo guardar el archivo'));
    };
    env.addEventListener('vnsite-save-result', onResult);
    try {
      env.webkit.messageHandlers.vnsiteSaveFile.postMessage(
        JSON.stringify({ filename, text }));
    } catch (err) {
      env.removeEventListener('vnsite-save-result', onResult);
      reject(err);
    }
  });
}

// Abre el selector si existe. Devuelve el handle, null si no hay API, y
// lanza AbortError si el usuario cancela. Conviene llamarlo justo tras
// el clic, antes de esperas largas, por la activación del usuario.
export async function pickSaveHandle(filename, env = globalThis) {
  if (typeof env.showSaveFilePicker !== 'function') return null;
  return env.showSaveFilePicker({
    suggestedName: filename,
    types: [{ description: 'Libreta de vnsite (JSON)', accept: { 'application/json': ['.json'] } }],
  });
}

export async function writeToHandle(handle, text) {
  const writable = await handle.createWritable();
  try {
    await writable.write(text);
    await writable.close();
  } catch (err) {
    try { await writable.abort(); } catch { /* nada que abortar */ }
    throw err;
  }
}

export function downloadText(text, filename, env = globalThis) {
  const blob = new env.Blob([text], { type: 'application/json' });
  const a = env.document.createElement('a');
  a.href = env.URL.createObjectURL(blob);
  a.download = filename;
  env.document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => env.URL.revokeObjectURL(a.href), 5000);
}

// Guardado completo en un paso: 'native' en la app GTK, 'picker' si
// eligió carpeta en la web, 'download' si fue descarga normal.
export async function saveTextFile(text, filename, env = globalThis) {
  if (hasNativeSave(env)) {
    await saveViaNative(text, filename, env);
    return 'native';
  }
  const handle = await pickSaveHandle(filename, env);
  if (handle) {
    await writeToHandle(handle, text);
    return 'picker';
  }
  downloadText(text, filename, env);
  return 'download';
}
