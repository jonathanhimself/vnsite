import {
  WHATS_NEW_VERSION, shouldSendToRemote, shouldReceiveFromRemote,
  isPasteShortcut, extractRdpText, shouldShowWhatsNew,
} from './clipboard.js';
import { rdpAuthMode, describeRdpError, shouldPromptRdpCredentials, splitRdpUsername, classifyRdpError } from './rdp.js';
import { buildTree, groupOptions, groupPath, ROW_LIMIT, isLargeAddressBook, pageOf, groupCollapsed } from './groups.js';
import {
  normalizeMonitors, unionRect, monitorLayoutArray, wideDesktopSize, describeMonitors,
  mapPointerToCanvas, formatSpikeError,
} from './multimonitor.js';
import {
  isEncryptedExport, hasWebCrypto, encryptAddressBook, decryptAddressBook,
  pickSaveHandle, writeToHandle, downloadText, hasNativeSave,
  saveViaNative, saveCapability,
} from './address-book-crypto.js';

let RFB = null; // se carga tras el login: /novnc/ exige sesión
async function loadRFB() { if (!RFB) RFB = (await import('/novnc/core/rfb.js')).default; return RFB; }

const $ = (id) => document.getElementById(id);
const form = $('connect-form');
const statusEl = $('status');
const placeholder = $('placeholder');
const dialog = $('credentials-dialog');
const tabsEl = $('session-tabs');
const screensEl = $('screens');

// Cada sesión es un PC conectado: su propio RFB, su contenedor y su estado
// de pantallas. Solo una está visible; las demás siguen conectadas detrás.
const sessions = new Map();
let activeId = null;
let nextId = 1;

const active = () => sessions.get(activeId) || null;
let protocol = 'vnc';
let pendingKey = { key: '', passphrase: '' };
const DEFAULT_PORTS = { vnc: '5900', rdp: '3389', ssh: '22' };
function setProtocol(p) {
  protocol = p;
  for (const name of ['vnc', 'rdp', 'ssh']) {
    const b = $(`proto-${name}`);
    b.classList.toggle('active', name === p);
    b.setAttribute('aria-pressed', String(name === p));
  }
  const portEl = $('port');
  if (Object.values(DEFAULT_PORTS).includes(portEl.value) || !portEl.value) {
    portEl.value = DEFAULT_PORTS[p];
  }
  $('key-btn').hidden = p !== 'ssh';
}
$('proto-vnc').addEventListener('click', () => setProtocol('vnc'));
$('proto-rdp').addEventListener('click', () => setProtocol('rdp'));
$('proto-ssh').addEventListener('click', () => setProtocol('ssh'));
$('key-btn').addEventListener('click', () => {
  $('key-text').value = pendingKey.key;
  $('key-passphrase').value = pendingKey.passphrase;
  $('key-dialog').showModal();
  $('key-text').focus();
});
$('key-cancel').addEventListener('click', () => $('key-dialog').close());
// Cancelar en los diálogos de credenciales: type=button en el HTML para que
// Enter en usuario/contraseña active Conectar/Enviar (único submit) y no
// Cancelar. Aquí cerramos con returnValue 'cancel' explícito.
$('cred-cancel').addEventListener('click', () => dialog.close('cancel'));
$('rdp-cred-cancel').addEventListener('click',
  () => $('rdp-credentials-dialog').close('cancel'));
$('key-clear').addEventListener('click', () => {
  pendingKey = { key: '', passphrase: '' };
  $('key-btn').classList.remove('has-key');
  $('key-btn').textContent = '🔑 Clave';
  $('key-dialog').close();
});
$('key-form').addEventListener('submit', (e) => {
  e.preventDefault();
  pendingKey = { key: $('key-text').value.trim(), passphrase: $('key-passphrase').value };
  $('key-btn').classList.toggle('has-key', !!pendingKey.key);
  $('key-btn').textContent = pendingKey.key ? '🔑 Clave ✓' : '🔑 Clave';
  $('key-dialog').close();
});

// Calidad de imagen (JPEG del encoding Tight) y nivel de compresión:
// menor calidad = menos ancho de banda y conexión más ágil en redes lentas.
const QUALITY_PRESETS = {
  9: { quality: 9, compression: 2 },
  6: { quality: 6, compression: 2 },
  4: { quality: 4, compression: 5 },
  2: { quality: 2, compression: 7 },
  0: { quality: 0, compression: 9 },
};
function applyQuality(session) {
  if (!session.rfb) return;
  const preset = QUALITY_PRESETS[session.quality] || QUALITY_PRESETS[6];
  session.rfb.qualityLevel = preset.quality;
  session.rfb.compressionLevel = preset.compression;
}

// ---------- Portapapeles compartido (VNC y RDP) ----------
// Preferencia por usuario guardada en el servidor (casilla «Portapapeles»).
// La Clipboard API exige contexto seguro (HTTPS o localhost): servida por
// HTTP en IP interna, el navegador la bloquea y degradamos con elegancia:
// el pegado local se captura del evento paste (Ctrl+V) y el texto que viene
// del remoto se muestra en un panel listo para copiar con un clic.
// El contenido nunca se registra en logs ni se guarda.
let userPrefs = { shareClipboard: true, whatsNewSeen: '' };
let shareClipboard = true;
let clipboardReadDenied = false;

async function savePrefs(patch) {
  userPrefs = { ...userPrefs, ...patch };
  shareClipboard = userPrefs.shareClipboard;
  $('share-clipboard').checked = shareClipboard;
  try {
    const data = await api('/api/me/prefs', { method: 'PUT', body: patch });
    userPrefs = data.prefs;
    shareClipboard = userPrefs.shareClipboard;
    $('share-clipboard').checked = shareClipboard;
  } catch { /* sin red: queda aplicado en esta pestaña */ }
}
$('share-clipboard').addEventListener('change', (e) => {
  savePrefs({ shareClipboard: e.target.checked });
  if (!e.target.checked) $('clipboard-panel').hidden = true;
});

const isGraphical = (s) => s && (s.protocol === 'vnc' || s.protocol === 'rdp');

async function sendTextToRemote(session, text) {
  if (!isGraphical(session) || !session.connected) return false;
  if (!shouldSendToRemote({ enabled: shareClipboard, viewOnly: session.viewOnly,
    text, lastSynced: session.lastClipboard })) return false;
  session.lastClipboard = text;
  try {
    if (session.protocol === 'vnc' && session.rfb) {
      // ClientCutText / extended clipboard, según soporte el servidor.
      session.rfb.clipboardPasteFrom(text);
      return true;
    }
    if (session.protocol === 'rdp' && session.rdp && session.rdpMod) {
      const data = new session.rdpMod.ClipboardData();
      data.addText('text/plain', text);
      await session.rdp.onClipboardPaste(data);
      return true;
    }
  } catch { /* el canal puede no estar listo; no romper la sesión */ }
  return false;
}

function showClipboardPanel(text) {
  $('clipboard-panel-text').value = text;
  $('clipboard-panel-done').hidden = true;
  $('clipboard-panel').hidden = false;
}

async function receiveTextFromRemote(session, text) {
  if (!shouldReceiveFromRemote({ enabled: shareClipboard, text,
    lastSynced: session.lastClipboard })) return;
  session.lastClipboard = text;
  if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return; // ya está en el portapapeles local
    } catch { /* permiso denegado o sin foco: panel manual */ }
  }
  showClipboardPanel(text);
}
$('clipboard-panel-close').addEventListener('click', () => { $('clipboard-panel').hidden = true; });
$('clipboard-panel-copy').addEventListener('click', async () => {
  const area = $('clipboard-panel-text');
  let copied = false;
  if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
    try { await navigator.clipboard.writeText(area.value); copied = true; } catch { /* sigue el plan B */ }
  }
  if (!copied) {
    area.focus(); area.select();
    try { copied = document.execCommand('copy'); } catch { copied = false; }
  }
  $('clipboard-panel-done').hidden = !copied;
  if (copied) setTimeout(() => { $('clipboard-panel').hidden = true; }, 900);
});

// En contexto seguro, al volver a la ventana sincronizamos el portapapeles
// local hacia el remoto para que su Ctrl+V pegue lo último copiado aquí.
async function syncLocalClipboardTo(session) {
  if (!isGraphical(session) || !session.connected || !shareClipboard || session.viewOnly) return;
  if (!window.isSecureContext || !navigator.clipboard || !navigator.clipboard.readText) return;
  if (clipboardReadDenied) return;
  try {
    const text = await navigator.clipboard.readText();
    await sendTextToRemote(session, text);
  } catch { clipboardReadDenied = true; }
}
window.addEventListener('focus', () => syncLocalClipboardTo(active()));

// Ctrl+V dentro de la sesión: interceptamos la tecla antes de que llegue
// al remoto, capturamos el texto del evento paste (funciona también en
// HTTP), lo enviamos al portapapeles remoto y solo entonces mandamos el
// Ctrl+V para que pegue el texto nuevo, no el anterior.
let pendingPasteSession = null;
function sendPasteKeys(session) {
  if (!session.connected || session.viewOnly) return;
  if (session.protocol === 'vnc' && session.rfb) {
    session.rfb.sendKey(0xffe3, 'ControlLeft', true);
    session.rfb.sendKey(0x0076, 'KeyV', true);
    session.rfb.sendKey(0x0076, 'KeyV', false);
    session.rfb.sendKey(0xffe3, 'ControlLeft', false);
  } else if (session.protocol === 'rdp') {
    for (const [code, down] of [[0x1D, true], [0x2F, true], [0x2F, false], [0x1D, false]]) {
      rdpInput(session, (DE) => down ? DE.keyPressed(code) : DE.keyReleased(code));
    }
  }
}
const inFormField = (el) => !!(el && el.closest
  && el.closest('input, textarea, select, dialog, [contenteditable]'));
document.addEventListener('keydown', (e) => {
  const session = active();
  if (!isGraphical(session) || !session.connected || !shareClipboard || session.viewOnly) return;
  if (!isPasteShortcut(e) || inFormField(e.target)) return;
  if (!session.el.contains(e.target) && e.target !== document.body) return;
  e.stopPropagation(); // que no llegue aún al remoto; sin preventDefault para que nazca el paste
  pendingPasteSession = session;
  setTimeout(() => {
    if (pendingPasteSession !== session) return;
    pendingPasteSession = null;
    // No hubo evento paste (p. ej. portapapeles sin texto): intentamos leer
    // el portapapeles si el navegador lo permite y pegamos igualmente.
    syncLocalClipboardTo(session).finally(() => sendPasteKeys(session));
  }, 350);
}, true);
document.addEventListener('paste', async (e) => {
  const session = pendingPasteSession || active();
  if (!isGraphical(session) || !session.connected || !shareClipboard || session.viewOnly) return;
  if (inFormField(e.target)) return;
  const text = e.clipboardData ? e.clipboardData.getData('text') : '';
  if (!text) return;
  e.preventDefault();
  pendingPasteSession = null;
  await sendTextToRemote(session, text);
  setTimeout(() => sendPasteKeys(session), 60);
}, true);

// ---------- Diálogo de novedades (una vez por usuario) ----------
function maybeShowWhatsNew() {
  if (!currentUser) return;
  const localKey = `vnsite-whats-new-${currentUser.username}`;
  let localSeen = '';
  try { localSeen = localStorage.getItem(localKey) || ''; } catch { /* sin localStorage */ }
  if (!shouldShowWhatsNew({ seenVersion: userPrefs.whatsNewSeen, localSeenVersion: localSeen })) return;
  const dlg = $('whats-new-dialog');
  if (dlg.open) return;
  dlg.addEventListener('close', () => {
    try { localStorage.setItem(localKey, WHATS_NEW_VERSION); } catch { /* respaldo solo */ }
    savePrefs({ whatsNewSeen: WHATS_NEW_VERSION });
  }, { once: true });
  dlg.showModal();
  $('whats-new-close').focus();
}
$('whats-new-close').addEventListener('click', () => $('whats-new-dialog').close());

// Ayuda integrada: cuadro centrado con el manual animado autocontenido,
// sin red. La app de escritorio muestra public/ayuda.html y la webapp
// public/ayuda-web.html, con login y gestión de usuarios. El iframe carga
// al primer clic; Esc cierra el diálogo de forma nativa.
let helpSingleUser = false;
$('help-btn').addEventListener('click', () => {
  const frame = $('help-frame');
  const src = helpSingleUser ? '/ayuda.html' : '/ayuda-web.html';
  if (frame.getAttribute('src') !== src) frame.src = src;
  $('help-dialog').showModal();
  $('help-close').focus();
});
$('help-close').addEventListener('click', () => $('help-dialog').close());

function setStatus(text, kind = '') {
  statusEl.textContent = text;
  statusEl.title = text;
  statusEl.className = kind;
}

function detectScreens(session) {
  const { rfb } = session;
  if (!rfb || !rfb._fbWidth || !rfb._fbHeight) return 1;
  // Un escritorio mucho más ancho que un monitor 16:9 casi seguro son
  // varios monitores en fila (p. ej. 3840x1080 = 2 x 1920x1080).
  const n = Math.round(rfb._fbWidth / (rfb._fbHeight * 16 / 9));
  return Math.max(1, Math.min(n, 4));
}

const ALL_SCREENS_ICON = '<svg width="22" height="16" viewBox="0 0 22 16" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="1" y="2" width="9" height="9" rx="1.5"/><rect x="12" y="2" width="9" height="9" rx="1.5"/><path d="M5.5 11v2.5M16.5 11v2.5M3 15h5M14 15h5" stroke-linecap="round"/></svg>';

function renderScreenSwitcher() {
  const bar = $('screen-switcher');
  const session = active();
  bar.innerHTML = '';
  if (!session || session.protocol !== 'vnc' || !session.connected || session.screenCount < 2) { bar.hidden = true; return; }
  bar.hidden = false;
  const makeBtn = (index, content, title) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = content;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.setAttribute('aria-pressed', String(session.screenIndex === index));
    if (session.screenIndex === index) b.classList.add('active');
    b.addEventListener('click', () => {
      session.screenIndex = index;
      applyScreen(session);
      session.rfb.focus();
    });
    bar.appendChild(b);
  };
  makeBtn(0, ALL_SCREENS_ICON, 'Todas las pantallas');
  for (let i = 1; i <= session.screenCount; i++) makeBtn(i, String(i), `Pantalla ${i}`);
}

function applyScreen(session) {
  if (!session || session.protocol !== 'vnc' || !session.rfb) return;
  session.screenCount = detectScreens(session);
  if (session.screenIndex > session.screenCount) session.screenIndex = 0;
  if (session.id === activeId) renderScreenSwitcher();
  const { rfb } = session;
  if (session.screenIndex === 0) {
    rfb.clipViewport = false;
    rfb.scaleViewport = true;
    return;
  }
  const display = rfb._display;
  const screenW = Math.round(rfb._fbWidth / session.screenCount);
  const wrap = $('screen-wrap');
  // El viewport de noVNC se mide en píxeles del framebuffer remoto y la
  // escala solo afecta al tamaño CSS del canvas. Además, noVNC reajusta el
  // viewport al tamaño del contenedor en cada resize de ventana, así que
  // hay que reaplicar la vista tras esos reajustes (ver listener de resize).
  rfb.scaleViewport = false;
  rfb.clipViewport = true;
  display.viewportChangeSize(screenW, rfb._fbHeight);
  display.scale = Math.min(wrap.clientWidth / screenW, wrap.clientHeight / rfb._fbHeight);
  const vp = display._viewportLoc;
  display.viewportChangePos((session.screenIndex - 1) * screenW - vp.x, -vp.y);
}

function renderTabs() {
  tabsEl.innerHTML = '';
  tabsEl.hidden = sessions.size === 0;
  for (const session of sessions.values()) {
    const tab = document.createElement('div');
    tab.className = 'session-tab' + (session.id === activeId ? ' active' : '');
    tab.title = session.label;
    const dot = document.createElement('span');
    dot.className = 'dot ' + (session.connected ? 'on' : 'off');
    const name = document.createElement('span');
    name.className = 'tab-name';
    name.textContent = session.desktopName || session.label;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'tab-close';
    close.textContent = '×';
    close.title = `Desconectar ${session.label}`;
    close.setAttribute('aria-label', `Desconectar ${session.label}`);
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      closeSession(session.id);
    });
    tab.append(dot, name, close);
    tab.addEventListener('click', () => activateSession(session.id));
    tabsEl.appendChild(tab);
  }
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'tab-add';
  add.textContent = '+';
  add.title = 'Conectar a otro PC';
  add.setAttribute('aria-label', 'Conectar a otro PC');
  add.addEventListener('click', () => $('host').focus());
  tabsEl.appendChild(add);
}

function updateUI() {
  const session = active();
  const connected = !!(session && session.connected);
  $('disconnect-btn').disabled = !session;
  $('cad-btn').disabled = !connected;
  $('fullscreen-btn').disabled = !connected;
  $('view-only').checked = session ? session.viewOnly : false;
  if (session) $('quality').value = String(session.quality);
  placeholder.style.display = sessions.size === 0 ? 'flex' : 'none';
  if (session) {
    setStatus(session.statusText, session.statusKind);
    document.title = `vnsite — ${session.desktopName || session.label}`;
  } else {
    setStatus('Sin conexión');
    document.title = 'vnsite — Cliente VNC/RDP/SSH web';
  }
  renderTabs();
  renderScreenSwitcher();
}

function activateSession(id) {
  if (!sessions.has(id)) return;
  activeId = id;
  for (const session of sessions.values()) {
    session.el.style.display = session.id === id ? 'block' : 'none';
  }
  const session = active();
  // Al volver a una sesión, noVNC puede haber reajustado su vista mientras
  // estaba oculta; reaplicamos la pantalla elegida.
  if (session.connected) applyScreen(session);
  updateUI();
  if (session.connected && session.rfb) session.rfb.focus();
  if (session.connected && session.canvas) session.canvas.focus();
  if (session.connected) syncLocalClipboardTo(session);
  if (session.protocol === 'ssh' && session.fitAddon) {
    requestAnimationFrame(() => { try { session.fitAddon.fit(); } catch {} session.term.focus(); });
  }
}

function closeSession(id) {
  const session = sessions.get(id);
  if (!session) return;
  session.closing = true;
  try { if (session.rfb) session.rfb.disconnect(); } catch { /* ya estaba cerrada */ }
  try { if (session.rdp) session.rdp.shutdown(); } catch { /* ya estaba cerrada */ }
  try { if (session.ws) session.ws.close(); } catch { /* ya estaba cerrada */ }
  try { if (session.term) session.term.dispose(); } catch { /* ya estaba cerrada */ }
  session.el.remove();
  sessions.delete(id);
  if (activeId === id) {
    const rest = [...sessions.keys()];
    activeId = rest.length ? rest[rest.length - 1] : null;
    if (activeId !== null) {
      activateSession(activeId);
      return;
    }
  }
  updateUI();
}

function askCredentials(types, session) {
  return new Promise((resolve) => {
    const needUser = types.includes('username');
    const needPass = types.includes('password');
    $('cred-username-row').style.display = needUser ? 'block' : 'none';
    $('cred-password-row').style.display = needPass ? 'block' : 'none';
    $('cred-username').value = session.username || '';
    $('cred-password').value = '';
    $('credentials-text').textContent =
      `${session.label}: ` + (needUser && needPass ? 'introduce usuario y contraseña VNC.'
      : needUser ? 'introduce el usuario VNC.'
      : 'introduce la contraseña VNC.');
    const onClose = () => {
      dialog.removeEventListener('close', onClose);
      if (dialog.returnValue !== 'ok') { resolve(null); return; }
      resolve({
        username: $('cred-username').value,
        password: $('cred-password').value,
      });
    };
    dialog.addEventListener('close', onClose);
    dialog.returnValue = 'cancel';
    dialog.showModal();
    (needUser ? $('cred-username') : $('cred-password')).focus();
  });
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  startConnection({
    protocol,
    host: $('host').value.trim(),
    port: $('port').value.trim() || DEFAULT_PORTS[protocol],
    username: $('username').value,
    password: $('password').value,
    privateKey: pendingKey.key,
    passphrase: pendingKey.passphrase,
    name: '',
  });
});

async function startConnection({ protocol: connProtocol, host, port, username, password, name, privateKey = '', passphrase = '', entryId = null }) {
  port = String(port);
  if (!host) return;
  // Si ya hay una sesión con ese destino, simplemente pasamos a ella.
  for (const session of sessions.values()) {
    if (session.protocol === connProtocol && session.host === host && session.port === port) {
      activateSession(session.id);
      return;
    }
  }
  if (connProtocol === 'rdp') { connectRdp(host, port, username, password, name); return; }
  if (connProtocol === 'ssh') { connectSsh(host, port, username, password, name, privateKey, passphrase, entryId); return; }

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/websockify?host=${encodeURIComponent(host)}&port=${encodeURIComponent(port)}`;

  const credentials = {};
  if (username) credentials.username = username;
  if (password) credentials.password = password;

  const el = document.createElement('div');
  el.className = 'screen';
  screensEl.appendChild(el);

  const session = {
    id: nextId++,
    host,
    port,
    protocol: 'vnc',
    label: name ? `${name} · VNC ${host}:${port}` : `VNC ${host}:${port}`,
    name: name || '',
    username,
    password: password || '',
    desktopName: '',
    el,
    rfb: null,
    connected: false,
    closing: false,
    screenIndex: 0,
    screenCount: 1,
    viewOnly: $('view-only').checked,
    quality: Number($('quality').value),
    lastClipboard: null,
    statusText: `Conectando a ${host}:${port}…`,
    statusKind: '',
  };
  sessions.set(session.id, session);

  const RFBClass = await loadRFB();
  const rfb = new RFBClass(el, url, { credentials, shared: true });
  session.rfb = rfb;
  rfb.scaleViewport = true;
  rfb.resizeSession = false;
  rfb.viewOnly = session.viewOnly;
  applyQuality(session);
  rfb.focusOnClick = true;

  rfb.addEventListener('connect', () => {
    session.connected = true;
    session.statusText = `Conectado a ${session.label}`;
    session.statusKind = 'ok';
    applyScreen(session);
    updateUI();
    if (session.id === activeId) rfb.focus();
    syncLocalClipboardTo(session);
  });

  // ServerCutText / extended clipboard: texto copiado en el equipo remoto.
  rfb.addEventListener('clipboard', (e) => {
    receiveTextFromRemote(session, e.detail && e.detail.text);
  });

  rfb.addEventListener('disconnect', (e) => {
    if (session.closing) return;
    const clean = e.detail && e.detail.clean;
    session.connected = false;
    session.statusText = clean ? `Desconectado de ${session.label}`
      : `Conexión perdida o rechazada en ${session.label} (revisa IP, puerto y contraseña)`;
    session.statusKind = clean ? '' : 'error';
    updateUI();
  });

  rfb.addEventListener('credentialsrequired', async (e) => {
    const types = (e.detail && e.detail.types) || ['password'];
    const entered = await askCredentials(types, session);
    if (!entered) {
      session.statusText = `Conexión cancelada en ${session.label}: faltan credenciales`;
      session.statusKind = 'error';
      updateUI();
      rfb.disconnect();
      return;
    }
    if (entered.username) session.username = entered.username;
    if (entered.password) session.password = entered.password;
    rfb.sendCredentials(entered);
  });

  rfb.addEventListener('securityfailure', (e) => {
    const reason = e.detail && e.detail.reason ? `: ${e.detail.reason}` : '';
    session.statusText = `Fallo de seguridad/autenticación en ${session.label}${reason}`;
    session.statusKind = 'error';
    updateUI();
  });

  rfb.addEventListener('desktopname', (e) => {
    session.desktopName = e.detail.name;
    updateUI();
  });

  activateSession(session.id);
}

$('disconnect-btn').addEventListener('click', () => {
  if (activeId !== null) closeSession(activeId);
});
$('view-only').addEventListener('change', (e) => {
  const session = active();
  if (!session) return;
  session.viewOnly = e.target.checked;
  if (session.rfb) session.rfb.viewOnly = session.viewOnly;
});
$('cad-btn').addEventListener('click', () => {
  const session = active();
  if (session && session.connected && session.rfb) session.rfb.sendCtrlAltDel();
  else if (session && session.connected && session.rdp) sendCtrlAltDelRdp(session);
});

// ---------- Spike multimonitor RDP ----------
// Prueba de viabilidad: pantalla completa en una pantalla, en todas con
// layout multimonitor real (extensión monitor_layout de IronRDP) o en
// todas con escritorio ancho único (resize). El registro en pantalla dice
// qué se envió y qué tamaño devolvió el servidor, para saber qué
// escenario es el real. Las carcasas nativas exponen window.vnsiteMonitors
// {list, span, restore, fullscreenOne}; en web se intenta
// getScreenDetails() (Chrome/Edge, con permiso).
let spikeState = null; // {sessionId, mode, prev:{width,height}, monitors}

function spikeLog(msg) {
  console.log('[spike-multimonitor]', msg);
  let panel = $('spike-log');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'spike-log';
    panel.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:9999;'
      + 'max-width:min(560px,92vw);max-height:46vh;overflow:auto;background:rgba(10,14,22,.94);'
      + 'color:#d7f9e8;border:1px solid #2b6cb0;border-radius:10px;padding:10px 12px;'
      + 'font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap';
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;gap:8px;align-items:center;margin-bottom:6px';
    const title = document.createElement('strong');
    title.textContent = 'Spike multimonitor';
    const reconnect = document.createElement('button');
    reconnect.id = 'spike-reconnect';
    reconnect.type = 'button';
    reconnect.textContent = 'Reconectar con layout';
    reconnect.hidden = true;
    reconnect.addEventListener('click', spikeReconnectWithLayout);
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Cerrar registro';
    close.addEventListener('click', () => panel.remove());
    head.append(title, reconnect, close);
    const body = document.createElement('div');
    body.id = 'spike-log-body';
    panel.append(head, body);
    document.body.appendChild(panel);
  }
  const body = $('spike-log-body');
  body.textContent += `${new Date().toLocaleTimeString()} ${msg}\n`;
  panel.scrollTop = panel.scrollHeight;
}


// Puente GTK: la carcasa registra el handler vnsiteMonitors; aquí lo
// envolvemos en la interfaz común window.vnsiteMonitors con promesas.
if (!window.vnsiteMonitors
    && window.webkit && window.webkit.messageHandlers
    && window.webkit.messageHandlers.vnsiteMonitors) {
  let nextReq = 1;
  const pending = new Map();
  window.addEventListener('vnsite-monitors-result', (e) => {
    const d = e.detail || {};
    const entry = pending.get(d.id);
    if (!entry) return;
    pending.delete(d.id);
    if (d.ok) entry.resolve(d.result);
    else entry.reject(new Error(d.error || 'puente de pantallas'));
  });
  const call = (action, rect) => new Promise((resolve, reject) => {
    const id = nextReq++;
    pending.set(id, { resolve, reject });
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error('sin respuesta del puente de pantallas'));
    }, 5000);
    window.webkit.messageHandlers.vnsiteMonitors.postMessage(
      JSON.stringify({ id, action, rect: rect || null }));
  });
  window.vnsiteMonitors = {
    list: () => call('list'),
    span: (rect) => call('span', rect),
    restore: () => call('restore'),
    fullscreenOne: () => call('fullscreen-one'),
  };
}

async function listLocalMonitors() {
  try {
    if (window.vnsiteMonitors && window.vnsiteMonitors.list) {
      return normalizeMonitors(await window.vnsiteMonitors.list());
    }
  } catch (err) { spikeLog(`Puente nativo de pantallas falló: ${formatSpikeError(err)}`); }
  try {
    if (window.getScreenDetails) {
      const details = await window.getScreenDetails();
      return normalizeMonitors(details.screens.map((sc) => ({
        left: sc.left, top: sc.top, width: sc.width, height: sc.height,
        // getScreenDetails da píxeles CSS: physical:false hace que
        // normalizeMonitors convierta a físicos con el DPI de cada una.
        scale: sc.devicePixelRatio || window.devicePixelRatio || 1,
        physical: false, primary: sc.isPrimary,
        name: sc.label || '',
      })));
    }
  } catch (err) { spikeLog(`getScreenDetails no disponible: ${formatSpikeError(err)}`); }
  return [];
}

function askFullscreenMode(monitors) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.innerHTML = '<form method="dialog">'
      + '<h3>Pantalla completa (spike multimonitor)</h3>'
      + `<p class="dialog-note">Pantallas detectadas: ${describeMonitors(monitors)}</p>`
      + '<div class="dialog-buttons" style="flex-direction:column;align-items:stretch">'
      + '<button value="one">Esta pantalla</button>'
      + '<button value="layout">Todas, layout multimonitor</button>'
      + '<button value="wide">Todas, escritorio ancho</button>'
      + '<button value="cancel" type="button">Cancelar</button>'
      + '</div></form>';
    dlg.querySelector('[value="cancel"]').addEventListener('click', () => dlg.close('cancel'));
    dlg.addEventListener('close', () => {
      const v = dlg.returnValue;
      dlg.remove();
      resolve(['one', 'layout', 'wide'].includes(v) ? v : null);
    });
    document.body.appendChild(dlg);
    dlg.returnValue = 'cancel';
    dlg.showModal();
  });
}

async function spanWindow(monitors) {
  const union = unionRect(monitors);
  if (window.vnsiteMonitors && window.vnsiteMonitors.span) {
    try {
      const r = await window.vnsiteMonitors.span(union);
      spikeLog(`Ventana extendida a ${union.width}×${union.height} en ${union.left},${union.top}`
        + `${r && r.note ? ` (${r.note})` : ''}`);
      return true;
    } catch (err) { spikeLog(`No se pudo extender la ventana: ${formatSpikeError(err)}`); }
  } else {
    spikeLog('Esta carcasa no puede extender la ventana a todas las pantallas; '
      + 'se pide igualmente el tamaño al destino.');
  }
  return false;
}

// Modo span: fuera el chrome de vnsite (toolbar, libreta, pestañas)
// para que el canvas llene la ventana extendida entera. Queda un botón
// flotante discreto para salir; Esc también sale si el foco no está en
// el canvas RDP (ahí Esc va al destino, como debe ser).
function enterSpanChrome(session) {
  document.body.classList.add('span-mode');
  if (session && session.canvas) session.canvas.classList.add('span-canvas');
  if (!$('span-exit-btn')) {
    const btn = document.createElement('button');
    btn.id = 'span-exit-btn';
    btn.type = 'button';
    btn.textContent = 'Salir de pantalla completa';
    btn.title = 'Salir del modo todas las pantallas';
    btn.addEventListener('click', () => exitSpikeFullscreen());
    document.body.appendChild(btn);
  }
  if (session && session.canvas) session.canvas.focus();
}

function exitSpanChrome() {
  document.body.classList.remove('span-mode');
  document.querySelectorAll('.span-canvas').forEach((c) => c.classList.remove('span-canvas'));
  const btn = $('span-exit-btn');
  if (btn) btn.remove();
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !document.body.classList.contains('span-mode')) return;
  const session = active();
  if (session && document.activeElement === session.canvas) return; // Esc al destino
  exitSpikeFullscreen();
});

// Geometría real tras extender: ventana, DPR, wrap y canvas, para ver
// dónde se pierde el 1:1 entre unión física y lo que se pinta.
function logSpikeGeometry(session, monitors, when) {
  const union = unionRect(monitors);
  const wrap = $('screen-wrap');
  const wr = wrap ? wrap.getBoundingClientRect() : null;
  const canvas = session && session.canvas;
  const cr = canvas ? canvas.getBoundingClientRect() : null;
  spikeLog(`Geometría (${when}): unión física ${union.width}×${union.height} en ${union.left},${union.top}`
    + ` · ventana inner ${window.innerWidth}×${window.innerHeight} CSS, DPR ${window.devicePixelRatio || 1}`
    + ` (físico ≈${Math.round(window.innerWidth * (window.devicePixelRatio || 1))}×${Math.round(window.innerHeight * (window.devicePixelRatio || 1))})`
    + (wr ? ` · screen-wrap ${Math.round(wr.width)}×${Math.round(wr.height)} CSS` : '')
    + (canvas ? ` · canvas backing ${canvas.width}×${canvas.height}`
      + (cr ? `, CSS ${Math.round(cr.width)}×${Math.round(cr.height)} en ${Math.round(cr.left)},${Math.round(cr.top)}` : '') : ''));
}

function logServerSize(session, when) {
  try {
    const ds = session.rdp.desktopSize();
    spikeLog(`Tamaño que devuelve el servidor (${when}): ${ds.width}×${ds.height}`);
    return ds;
  } catch (err) {
    spikeLog(`desktopSize() falló (${when}): ${formatSpikeError(err)}`);
    return null;
  }
}

async function spikeReconnectWithLayout() {
  const session = active();
  if (!session || session.protocol !== 'rdp' || !spikeState) return;
  const { host, port, username, name } = session;
  const monitors = spikeState.monitors;
  const layout = monitorLayoutArray(monitors);
  const union = unionRect(monitors);
  spikeLog(`Reconectando con monitor_layout al conectar: [${layout.join(', ')}]`);
  closeSession(session.id);
  // Sin contraseña retenida: si el destino impone NLA saldrá el diálogo
  // de credenciales de siempre.
  await connectRdp(host, port, username || '', '', name || '',
    { monitorLayout: layout, desktop: union, spike: true });
  const fresh = active();
  if (fresh && spikeState) {
    spikeState.sessionId = fresh.id;
    enterSpanChrome(fresh);
    logSpikeGeometry(fresh, monitors, 'tras reconectar con layout');
  }
  const btn = $('spike-reconnect');
  if (btn) btn.hidden = true;
}

async function exitSpikeFullscreen() {
  const session = active();
  exitSpanChrome();
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
  if (window.vnsiteMonitors && window.vnsiteMonitors.restore) {
    try { await window.vnsiteMonitors.restore(); } catch { /* mejor esfuerzo */ }
  }
  if (session && session.protocol === 'rdp' && session.rdp && spikeState
      && spikeState.prev && session.id === spikeState.sessionId) {
    try {
      session.rdp.resize(spikeState.prev.width, spikeState.prev.height, 100, null, null);
      spikeLog(`Restaurado tamaño anterior ${spikeState.prev.width}×${spikeState.prev.height} con resize()`);
    } catch (err) { spikeLog(`resize() de restauración falló: ${formatSpikeError(err)}`); }
  }
  spikeState = null;
}

$('fullscreen-btn').addEventListener('click', async () => {
  const el = $('screen-wrap');
  if (document.fullscreenElement || spikeState) { await exitSpikeFullscreen(); return; }
  const session = active();
  if (!session || session.protocol !== 'rdp' || !session.connected || !session.rdp) {
    el.requestFullscreen();
    return;
  }
  const monitors = await listLocalMonitors();
  if (monitors.length < 2) {
    if (monitors.length === 1) spikeLog(`Una sola pantalla detectada: ${describeMonitors(monitors)}`);
    el.requestFullscreen();
    return;
  }
  const mode = await askFullscreenMode(monitors);
  if (!mode) return;
  const prev = logServerSize(session, 'antes');
  spikeState = {
    sessionId: session.id, mode, monitors,
    prev: prev ? { width: prev.width, height: prev.height } : null,
  };
  spikeLog(`Modo elegido: ${mode}. Pantallas: ${describeMonitors(monitors)}`);
  if (mode === 'one') {
    if (window.vnsiteMonitors && window.vnsiteMonitors.fullscreenOne) {
      try { await window.vnsiteMonitors.fullscreenOne(); return; }
      catch (err) { spikeLog(`fullscreenOne nativo falló: ${formatSpikeError(err)}`); }
    }
    el.requestFullscreen();
    return;
  }
  enterSpanChrome(session);
  await spanWindow(monitors);
  // Dar tiempo a que la carcasa redimensione y el WebView repinte.
  await new Promise((r) => setTimeout(r, 400));
  logSpikeGeometry(session, monitors, 'tras extender');
  if (mode === 'wide') {
    const size = wideDesktopSize(monitors);
    try {
      session.rdp.resize(size.width, size.height, 100, null, null);
      spikeLog(`resize() escritorio ancho enviado: ${size.width}×${size.height}`);
    } catch (err) { spikeLog(`resize() falló: ${formatSpikeError(err)}`); }
  } else {
    const layout = monitorLayoutArray(monitors);
    try {
      const result = session.rdp.invokeExtension(
        new session.rdpMod.Extension('monitor_layout', layout));
      spikeLog(`invokeExtension monitor_layout en caliente enviado: [${layout.join(', ')}]`
        + ` → resultado: ${JSON.stringify(result)}`);
    } catch (err) {
      spikeLog(`invokeExtension monitor_layout falló: ${formatSpikeError(err)}`);
    }
    const btn = $('spike-reconnect');
    if (btn) btn.hidden = false;
    spikeLog('Si el destino no pasa a multimonitor, pulsa «Reconectar con layout» '
      + 'en este registro y compara.');
  }
  setTimeout(() => { if (session.rdp) { logServerSize(session, 'tras 1,5 s'); logSpikeGeometry(session, monitors, 'tras 1,5 s'); } }, 1500);
  setTimeout(() => { if (session.rdp) { logServerSize(session, 'tras 4 s'); logSpikeGeometry(session, monitors, 'tras 4 s'); } }, 4000);
});

window.addEventListener('resize', () => {
  const session = active();
  if (!session || session.protocol !== 'vnc' || !session.connected || session.screenIndex === 0) return;
  // noVNC reajusta su viewport en un requestAnimationFrame tras el resize;
  // reaplicamos la vista de una pantalla justo después de ese reajuste.
  requestAnimationFrame(() => requestAnimationFrame(() => applyScreen(session)));
});


$('quality').addEventListener('change', (e) => {
  const session = active();
  if (!session) return;
  session.quality = Number(e.target.value);
  applyQuality(session);
});

// ---------- RDP (IronRDP WASM) ----------
let ironrdp = null;
async function loadIronRdp() {
  if (!ironrdp) {
    ironrdp = await import('/ironrdp/rdp_client.js');
    await ironrdp.default();
    if (ironrdp.setup) ironrdp.setup('info');
  }
  return ironrdp;
}

// Scancodes PS/2 set 1 por KeyboardEvent.code (teclado físico).
const SCANCODES = {
  Escape:0x01,Digit1:0x02,Digit2:0x03,Digit3:0x04,Digit4:0x05,Digit5:0x06,Digit6:0x07,Digit7:0x08,Digit8:0x09,Digit9:0x0A,Digit0:0x0B,Minus:0x0C,Equal:0x0D,Backspace:0x0E,Tab:0x0F,
  KeyQ:0x10,KeyW:0x11,KeyE:0x12,KeyR:0x13,KeyT:0x14,KeyY:0x15,KeyU:0x16,KeyI:0x17,KeyO:0x18,KeyP:0x19,BracketLeft:0x1A,BracketRight:0x1B,Enter:0x1C,ControlLeft:0x1D,
  KeyA:0x1E,KeyS:0x1F,KeyD:0x20,KeyF:0x21,KeyG:0x22,KeyH:0x23,KeyJ:0x24,KeyK:0x25,KeyL:0x26,Semicolon:0x27,Quote:0x28,Backquote:0x29,ShiftLeft:0x2A,Backslash:0x2B,
  KeyZ:0x2C,KeyX:0x2D,KeyC:0x2E,KeyV:0x2F,KeyB:0x30,KeyN:0x31,KeyM:0x32,Comma:0x33,Period:0x34,Slash:0x35,ShiftRight:0x36,NumpadMultiply:0x37,AltLeft:0x38,Space:0x39,CapsLock:0x3A,
  F1:0x3B,F2:0x3C,F3:0x3D,F4:0x3E,F5:0x3F,F6:0x40,F7:0x41,F8:0x42,F9:0x43,F10:0x44,NumLock:0x45,ScrollLock:0x46,
  Numpad7:0x47,Numpad8:0x48,Numpad9:0x49,NumpadSubtract:0x4A,Numpad4:0x4B,Numpad5:0x4C,Numpad6:0x4D,NumpadAdd:0x4E,Numpad1:0x4F,Numpad2:0x50,Numpad3:0x51,Numpad0:0x52,NumpadDecimal:0x53,
  F11:0x57,F12:0x58,NumpadEnter:0xE01C,ControlRight:0xE01D,NumpadDivide:0xE035,PrintScreen:0xE037,AltRight:0xE038,Home:0xE047,ArrowUp:0xE048,PageUp:0xE049,ArrowLeft:0xE04B,
  ArrowRight:0xE04D,End:0xE04F,ArrowDown:0xE050,PageDown:0xE051,Insert:0xE052,Delete:0xE053,MetaLeft:0xE05B,MetaRight:0xE05C,ContextMenu:0xE05D,
};

function rdpInput(session, makeEvent) {
  if (!session.rdp || session.viewOnly) return;
  try {
    const tx = new ironrdp.InputTransaction();
    tx.addEvent(makeEvent(ironrdp.DeviceEvent));
    session.rdp.applyInputs(tx);
  } catch { /* sesión cerrándose */ }
}

function sendCtrlAltDelRdp(session) {
  const seq = [[0x1D, true], [0x38, true], [0xE053, true], [0xE053, false], [0x38, false], [0x1D, false]];
  for (const [code, down] of seq) {
    rdpInput(session, (DE) => down ? DE.keyPressed(code) : DE.keyReleased(code));
  }
}

function attachRdpInput(session) {
  const canvas = session.canvas;
  canvas.tabIndex = 0;
  canvas.addEventListener('keydown', (e) => {
    const code = SCANCODES[e.code];
    if (code === undefined) return;
    e.preventDefault();
    rdpInput(session, (DE) => DE.keyPressed(code));
  });
  canvas.addEventListener('keyup', (e) => {
    const code = SCANCODES[e.code];
    if (code === undefined) return;
    e.preventDefault();
    rdpInput(session, (DE) => DE.keyReleased(code));
  });
  const pos = (e) => mapPointerToCanvas(
    e.clientX, e.clientY, canvas.getBoundingClientRect(),
    canvas.width, canvas.height,
    // En span el canvas llena la ventana (object-fit: fill): mapeo
    // proporcional directo. Fuera, contain con bandas corregidas.
    canvas.classList.contains('span-canvas') ? 'fill' : 'contain');
  canvas.addEventListener('mousemove', (e) => {
    const { x, y } = pos(e);
    rdpInput(session, (DE) => DE.mouseMove(x, y));
  });
  canvas.addEventListener('mousedown', (e) => {
    e.preventDefault(); canvas.focus();
    rdpInput(session, (DE) => DE.mouseButtonPressed(e.button));
  });
  canvas.addEventListener('mouseup', (e) => {
    e.preventDefault();
    rdpInput(session, (DE) => DE.mouseButtonReleased(e.button));
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.deltaY) rdpInput(session, (DE) => DE.wheelRotations(true, e.deltaY > 0 ? -1 : 1, 1));
    if (e.deltaX) rdpInput(session, (DE) => DE.wheelRotations(false, e.deltaX > 0 ? -1 : 1, 1));
  }, { passive: false });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
}

function askRdpCredentials(session, presetUsername = '', errorMsg = '') {
  return new Promise((resolve) => {
    const dlg = $('rdp-credentials-dialog');
    $('rdp-credentials-text').textContent =
      `${session.label}: el servidor exige autenticación previa (NLA). `
      + 'Introduce usuario y contraseña para conectar.';
    $('rdp-cred-username').value = presetUsername || '';
    $('rdp-cred-password').value = '';
    $('rdp-cred-domain').value = '';
    $('rdp-credentials-error').textContent = errorMsg || '';
    const onClose = () => {
      dlg.removeEventListener('close', onClose);
      const password = $('rdp-cred-password').value;
      $('rdp-cred-password').value = '';
      if (dlg.returnValue !== 'ok') { resolve(null); return; }
      resolve({
        username: $('rdp-cred-username').value,
        password,
        domain: $('rdp-cred-domain').value,
      });
    };
    dlg.addEventListener('close', onClose);
    dlg.returnValue = 'cancel';
    dlg.showModal();
    (presetUsername ? $('rdp-cred-password') : $('rdp-cred-username')).focus();
  });
}

async function connectRdp(host, port, username = '', password = '', name = '', opts = {}) {
  const el = document.createElement('div');
  el.className = 'screen';
  const canvas = document.createElement('canvas');
  canvas.className = 'rdp-canvas';
  el.appendChild(canvas);
  screensEl.appendChild(el);

  const wrap = $('screen-wrap');
  const width = opts.desktop ? opts.desktop.width
    : Math.max(800, Math.min(1920, wrap.clientWidth || 1280));
  const height = opts.desktop ? opts.desktop.height
    : Math.max(600, Math.min(1200, wrap.clientHeight || 720));
  canvas.width = width; canvas.height = height;

  const session = {
    id: nextId++, protocol: 'rdp', host, port,
    label: name ? `${name} · RDP ${host}:${port}` : `RDP ${host}:${port}`,
    name: name || '',
    username, desktopName: '', el, canvas,
    rfb: null, rdp: null, connected: false, closing: false,
    screenIndex: 0, screenCount: 1,
    viewOnly: $('view-only').checked, quality: Number($('quality').value),
    lastClipboard: null, rdpMod: null,
    statusText: `Conectando por RDP a ${host}:${port}…`, statusKind: '',
  };
  sessions.set(session.id, session);
  activateSession(session.id);

  // Un intento de conexión con unas credenciales concretas. Con usuario y
  // contraseña: CredSSP/NLA. Sin alguno de los dos: sin NLA, solo TLS, para
  // que el destino muestre su logon (ver public/rdp.js). La contraseña solo
  // vive en esta llamada: nunca se guarda en la sesión ni se registra.
  async function attempt(user, pass, domain = '') {
    const mod = await loadIronRdp();
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const split = splitRdpUsername(user, domain);
    const builder = new mod.SessionBuilder();
    builder.username(split.username || '');
    builder.password(pass || '');
    if (split.domain) builder.serverDomain(split.domain);
    builder.destination(`${host}:${port}`);
    builder.proxyAddress(`${proto}//${location.host}/rdp`);
    builder.authToken('none');
    builder.desktopSize(new mod.DesktopSize(width, height));
    builder.renderCanvas(canvas);
    const auth = rdpAuthMode(split.username, pass);
    session.rdpAuthMode = auth.mode;
    builder.extension(new mod.Extension('enable_tls', true));
    builder.extension(new mod.Extension('enable_credssp', auth.enableCredssp));
    if (opts.monitorLayout && opts.monitorLayout.length) {
      builder.extension(new mod.Extension('monitor_layout', opts.monitorLayout));
      spikeLog(`monitor_layout al conectar: [${opts.monitorLayout.join(', ')}], `
        + `desktopSize inicial ${width}×${height}`);
    }
    if (builder.canvasResizedCallback) {
      builder.canvasResizedCallback((...args) => {
        const [w, h] = args;
        if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
          canvas.width = w; canvas.height = h;
        }
        spikeLog(`canvasResizedCallback: argumentos ${JSON.stringify(args)}`);
      });
    }
    session.rdpMod = mod;
    builder.remoteClipboardChangedCallback((clipboardData) => {
      const text = extractRdpText(clipboardData);
      if (text) receiveTextFromRemote(session, text);
    });
    builder.forceClipboardUpdateCallback(() => {
      syncLocalClipboardTo(session);
    });
    builder.setCursorStyleCallbackContext(canvas);
    builder.setCursorStyleCallback((style) => { canvas.style.cursor = style || 'default'; });
    const rdp = await builder.connect();
    if (session.closing) { try { rdp.shutdown(); } catch {} return; }
    session.rdp = rdp;
    const ds = rdp.desktopSize();
    canvas.width = ds.width; canvas.height = ds.height;
    session.connected = true;
    session.statusText = `Conectado por RDP a ${host}:${port} (${ds.width}×${ds.height})`;
    session.statusKind = 'ok';
    attachRdpInput(session);
    updateUI();
    syncLocalClipboardTo(session);
    if (session.id === activeId) canvas.focus();
    rdp.run().then((info) => {
      if (session.closing) return;
      session.connected = false;
      session.statusText = `Sesión RDP terminada en ${session.label}${info && info.reason ? `: ${info.reason()}` : ''}`;
      session.statusKind = '';
      updateUI();
    }).catch((err) => {
      if (session.closing) return;
      session.connected = false;
      session.statusText = describeRdpError(err,
        { host, port, hasCredentials: session.rdpAuthMode === 'credssp' });
      session.statusKind = 'error';
      updateUI();
    });
  }

  try {
    await attempt(username, password);
  } catch (err) {
    if (session.closing) return;
    // Flujo Remmina/mstsc: sin credenciales y el servidor impone NLA →
    // pedirlas en diálogo y reintentar una vez, sin enseñar un error de
    // «PC desconectado». Cancelar cierra la pestaña limpio.
    if (shouldPromptRdpCredentials({ mode: session.rdpAuthMode, err })
        || classifyRdpError(err) === 'auth') {
      session.statusText = `${host}:${port} exige autenticación previa (NLA): introduce tus credenciales…`;
      session.statusKind = '';
      updateUI();
      // Hasta 3 intentos desde el diálogo: si CredSSP rechaza
      // (STATUS_LOGON_FAILURE), se vuelve a pedir con el error a la vista
      // y la ayuda de formato, como Remmina, en vez de dejar la pestaña
      // muerta. Cancelar cierra limpio.
      let preset = username;
      let lastError = classifyRdpError(err) === 'auth'
        ? describeRdpError(err, { host, port, hasCredentials: true }) : '';
      for (let i = 0; i < 3; i++) {
        const creds = await askRdpCredentials(session, preset, lastError);
        if (session.closing) return;
        if (!creds) { closeSession(session.id); return; }
        preset = creds.username;
        session.username = creds.username;
        session.statusText = `Conectando por RDP a ${host}:${port}…`;
        session.statusKind = '';
        updateUI();
        try {
          await attempt(creds.username, creds.password, creds.domain);
          return;
        } catch (retryErr) {
          if (session.closing) return;
          lastError = describeRdpError(retryErr,
            { host, port, hasCredentials: true });
          if (classifyRdpError(retryErr) !== 'auth') break;
        }
      }
      session.connected = false;
      session.statusText = lastError;
      session.statusKind = 'error';
      updateUI();
      return;
    }
    session.connected = false;
    session.statusText = describeRdpError(err,
      { host, port, hasCredentials: session.rdpAuthMode === 'credssp' });
    session.statusKind = 'error';
    updateUI();
  }
}

// ---------- Usuarios y libreta de direcciones ----------
let currentUser = null;
let entries = [];
let groups = [];

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'vnsite' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

async function initAuth() {
  try {
    const { user, prefs, singleUser } = await api('/api/me');
    onLoggedIn(user, prefs, singleUser);
  } catch {
    $('login-overlay').hidden = false;
    $('login-username').focus();
  }
}
// Intro animada al entrar: logo animado y, después, el texto de bienvenida.
// En la app de escritorio el título no menciona el navegador.
function playIntro(singleUser = false) {
  const title = $('intro-title');
  if (title) title.textContent = singleUser
    ? 'Cliente VNC/RDP/SSH'
    : 'Cliente VNC/RDP/SSH en el navegador';
  const logo = $('intro-logo'), ph = $('placeholder');
  if (!logo || !ph) return;
  ph.classList.add('intro-replay');
  logo.src = '/vnsite-intro-dark.svg?play=' + Date.now();
  requestAnimationFrame(() => requestAnimationFrame(() => ph.classList.add('intro-go')));
}
function onLoggedIn(user, prefs, singleUser = false) {
  currentUser = user;
  if (prefs) {
    userPrefs = prefs;
    shareClipboard = prefs.shareClipboard;
    $('share-clipboard').checked = shareClipboard;
  }
  $('login-overlay').hidden = true;
  $('user-chip').textContent = user.username + (user.role === 'admin' ? ' (admin)' : '');
  $('admin-btn').hidden = singleUser || user.role !== 'admin';
  // App de escritorio monousuario: sin login no hay sesión que cerrar.
  $('logout-btn').hidden = !!singleUser;
  $('user-chip').hidden = !!singleUser;
  // La flecha de Ayuda se muestra en ambos modos, cada uno con su manual:
  // app de escritorio sin usuarios y webapp con gestión de usuarios.
  helpSingleUser = !!singleUser;
  $('help-btn').hidden = false;
  $('help-btn').title = singleUser
    ? 'Abrir el manual de uso animado de la app'
    : 'Abrir el manual de uso animado de la webapp';
  $('help-btn').setAttribute('aria-label', singleUser
    ? 'Abrir la ayuda: manual de uso animado de la app'
    : 'Abrir la ayuda: manual de uso animado de la webapp');
  playIntro(singleUser);
  loadEntries();
  maybeShowWhatsNew();
}
$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').textContent = '';
  try {
    const { user, prefs } = await api('/api/login', { method: 'POST', body: {
      username: $('login-username').value.trim(), password: $('login-password').value } });
    $('login-password').value = '';
    onLoggedIn(user, prefs);
  } catch (err) { $('login-error').textContent = err.message; }
});
$('logout-btn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  location.reload();
});
$('sidebar-toggle').addEventListener('click', () => {
  $('address-book').classList.toggle('collapsed');
  window.dispatchEvent(new Event('resize'));
});

async function loadEntries() {
  try {
    const [entriesData, groupsData] = await Promise.all([
      api('/api/entries'), api('/api/groups')]);
    entries = entriesData.entries;
    groups = groupsData.groups;
    renderEntries();
    renderAddressPage();
  } catch (err) { setStatus(`Libreta: ${err.message}`, 'error'); }
}

let sidebarShown = ROW_LIMIT;
function renderEntries() {
  const filter = $('ab-search').value.trim().toLowerCase();
  const list = $('ab-list');
  list.innerHTML = '';
  const pathCache = new Map();
  const pathOf = (id) => {
    if (!pathCache.has(id)) pathCache.set(id, groupPath(groups, id));
    return pathCache.get(id);
  };
  const matched = entries.filter((e) => !filter
    || e.name.toLowerCase().includes(filter) || e.host.toLowerCase().includes(filter)
    || (e.groupId && pathOf(e.groupId).toLowerCase().includes(filter)));
  // Con miles de ordenadores no se pintan todas las tarjetas: primeras
  // ROW_LIMIT y «Mostrar más». El filtro trabaja sobre memoria.
  const { items: shown, remaining } = pageOf(matched, sidebarShown);
  $('ab-empty').hidden = entries.length !== 0;
  for (const entry of shown) {
    const card = document.createElement('div');
    card.className = 'ab-card';
    const top = document.createElement('div'); top.className = 'ab-card-top';
    const name = document.createElement('span'); name.className = 'ab-name';
    name.textContent = entry.name; name.title = entry.name;
    const star = document.createElement('button'); star.type = 'button';
    star.className = 'ab-star' + (entry.favorite ? ' fav' : '');
    star.textContent = entry.favorite ? '★' : '☆';
    star.title = entry.favorite ? 'Quitar de favoritos' : 'Marcar favorito';
    star.addEventListener('click', async () => {
      await api(`/api/entries/${entry.id}`, { method: 'PUT',
        body: { ...entry, favorite: !entry.favorite, groupId: entry.groupId ?? null } }).catch((err) => setStatus(err.message, 'error'));
      loadEntries();
    });
    const menuBtn = document.createElement('button'); menuBtn.type = 'button';
    menuBtn.className = 'ab-menu-btn'; menuBtn.textContent = '···';
    menuBtn.title = 'Editar o borrar';
    top.append(name, star, menuBtn);
    const sub = document.createElement('div'); sub.className = 'ab-sub';
    const pill = document.createElement('span');
    pill.className = `proto-pill ${entry.protocol}`;
    pill.textContent = entry.protocol.toUpperCase();
    const addr = document.createElement('span');
    addr.textContent = `${entry.host}:${entry.port}` + (entry.hasKey ? ' · 🔑' : entry.hasPassword ? ' · 🔒' : '');
    sub.append(pill, addr);
    const connect = document.createElement('button'); connect.type = 'button';
    connect.className = 'ab-connect'; connect.textContent = 'Conectar';
    connect.addEventListener('click', () => connectEntry(entry));
    const menu = document.createElement('div'); menu.className = 'ab-menu'; menu.hidden = true;
    const edit = document.createElement('button'); edit.type = 'button'; edit.textContent = 'Editar';
    edit.addEventListener('click', () => openEntryDialog(entry));
    const del = document.createElement('button'); del.type = 'button';
    del.className = 'danger'; del.textContent = 'Borrar';
    del.addEventListener('click', async () => {
      if (!confirm(`¿Borrar «${entry.name}» de tu libreta?`)) return;
      await api(`/api/entries/${entry.id}`, { method: 'DELETE' })
        .catch((err) => setStatus(err.message, 'error'));
      loadEntries();
    });
    menu.append(edit, del);
    menuBtn.addEventListener('click', () => { menu.hidden = !menu.hidden; });
    if (entry.groupId) {
      const path = document.createElement('div'); path.className = 'ab-group-path';
      path.textContent = '📁 ' + pathOf(entry.groupId);
      path.title = path.textContent;
      card.append(top, sub, path, connect, menu);
    } else {
      card.append(top, sub, connect, menu);
    }
    list.appendChild(card);
  }
  if (remaining) {
    const more = document.createElement('button');
    more.type = 'button'; more.className = 'ab-more';
    more.textContent = `Mostrar más (${remaining} restantes)`;
    more.addEventListener('click', () => { sidebarShown += ROW_LIMIT; renderEntries(); });
    list.appendChild(more);
  }
}
$('ab-search').addEventListener('input', () => { sidebarShown = ROW_LIMIT; renderEntries(); });

async function connectEntry(entry) {
  try {
    const { entry: full } = await api(`/api/entries/${entry.id}/connect`, { method: 'POST' });
    setProtocol(full.protocol);
    $('host').value = full.host;
    $('port').value = full.port;
    $('username').value = full.username || '';
    $('password').value = full.password || '';
    startConnection({ protocol: full.protocol, host: full.host, port: full.port,
      username: full.username || '', password: full.password || '', name: full.name,
      entryId: full.protocol === 'ssh' ? full.id : null });
    if (!$('address-page').hidden) closeAddressPage(); // al conectar, la libreta se cierra sola
    loadEntries(); // refresca orden por último uso
  } catch (err) { setStatus(err.message, 'error'); }
}

// Diálogo de entrada (nueva / editar / guardar conexión actual)
let editingId = null;
function fillGroupSelect(select, selectedId, excludeId = null, rootLabel = 'Sin grupo') {
  select.innerHTML = '';
  const root = document.createElement('option');
  root.value = ''; root.textContent = rootLabel;
  select.appendChild(root);
  for (const opt of groupOptions(groups, excludeId)) {
    const el = document.createElement('option');
    el.value = String(opt.id); el.textContent = opt.label;
    select.appendChild(el);
  }
  select.value = selectedId ? String(selectedId) : '';
}
function openEntryDialog(entry = null, prefill = null) {
  editingId = entry ? entry.id : null;
  $('entry-title').textContent = entry ? `Editar: ${entry.name}` : 'Nuevo PC';
  const src = entry || prefill || {};
  $('entry-name').value = src.name || '';
  $('entry-protocol').value = src.protocol || protocol;
  $('entry-host').value = src.host || '';
  $('entry-port').value = src.port || DEFAULT_PORTS[$('entry-protocol').value];
  $('entry-username').value = src.username || '';
  $('entry-password').value = (!entry && prefill && prefill.password) ? prefill.password : '';
  $('entry-password').placeholder = entry && entry.hasPassword
    ? '•••••• (guardada; escribe para cambiarla)' : '(opcional)';
  $('entry-clear-row').hidden = !(entry && entry.hasPassword);
  $('entry-clear-password').checked = false;
  $('entry-key-block').hidden = $('entry-protocol').value !== 'ssh';
  $('entry-ssh-key').value = (!entry && prefill && prefill.privateKey) ? prefill.privateKey : '';
  $('entry-ssh-key').placeholder = entry && entry.hasKey
    ? '(clave guardada; pega otra para cambiarla)' : '-----BEGIN OPENSSH PRIVATE KEY-----';
  $('entry-ssh-passphrase').value = (!entry && prefill && prefill.passphrase) ? prefill.passphrase : '';
  $('entry-clear-key-row').hidden = !(entry && entry.hasKey);
  $('entry-clear-key').checked = false;
  $('entry-favorite').checked = !!(entry && entry.favorite);
  fillGroupSelect($('entry-group'),
    entry ? entry.groupId : (prefill && prefill.groupId) || null);
  $('entry-error').textContent = '';
  $('entry-dialog').showModal();
  $('entry-name').focus();
}
$('entry-protocol').addEventListener('change', (e) => {
  const portEl = $('entry-port');
  if (Object.values(DEFAULT_PORTS).includes(portEl.value) || !portEl.value) {
    portEl.value = DEFAULT_PORTS[e.target.value];
  }
  $('entry-key-block').hidden = e.target.value !== 'ssh';
});
$('ab-new').addEventListener('click', () => openEntryDialog());
$('entry-cancel').addEventListener('click', () => $('entry-dialog').close());
$('entry-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {
    name: $('entry-name').value.trim(),
    protocol: $('entry-protocol').value,
    host: $('entry-host').value.trim(),
    port: Number($('entry-port').value),
    username: $('entry-username').value.trim(),
    favorite: $('entry-favorite').checked,
    groupId: $('entry-group').value ? Number($('entry-group').value) : null,
  };
  if ($('entry-password').value) body.password = $('entry-password').value;
  if ($('entry-clear-password').checked) body.clearPassword = true;
  if (body.protocol === 'ssh' && $('entry-ssh-key').value.trim()) {
    body.sshKey = $('entry-ssh-key').value.trim();
    body.sshPassphrase = $('entry-ssh-passphrase').value;
  }
  if ($('entry-clear-key').checked) body.clearKey = true;
  try {
    if (editingId) await api(`/api/entries/${editingId}`, { method: 'PUT', body });
    else await api('/api/entries', { method: 'POST', body });
    $('entry-dialog').close();
    loadEntries();
  } catch (err) { $('entry-error').textContent = err.message; }
});
$('save-conn-btn').addEventListener('click', () => {
  const session = active();
  if (session) {
    openEntryDialog(null, { name: session.name || '', protocol: session.protocol,
      host: session.host, port: session.port, username: session.username || '',
      password: session.password || '', privateKey: session.privateKey || '',
      passphrase: session.passphrase || '' });
  } else {
    openEntryDialog(null, { protocol, host: $('host').value.trim(),
      port: $('port').value, username: $('username').value, password: $('password').value,
      privateKey: pendingKey.key, passphrase: pendingKey.passphrase });
  }
});


// ---------- Panel deslizante de libreta con grupos ----------
const collapsedGroups = new Set(
  JSON.parse(localStorage.getItem('vnsite-collapsed-groups') || '[]'));
const expandedGroups = new Set(
  JSON.parse(localStorage.getItem('vnsite-expanded-groups') || '[]'));
function saveCollapsed() {
  localStorage.setItem('vnsite-collapsed-groups', JSON.stringify([...collapsedGroups]));
  localStorage.setItem('vnsite-expanded-groups', JSON.stringify([...expandedGroups]));
}
const shownByGroup = new Map(); // groupId|'ungrouped' -> filas visibles
function moreButton(remaining, onMore) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'ap-more';
  b.textContent = `Mostrar más (${remaining} restantes)`;
  b.addEventListener('click', onMore);
  return b;
}
let addressPageCloseTimer = null;
function openAddressPage() {
  clearTimeout(addressPageCloseTimer);
  const page = $('address-page');
  const scrim = $('address-page-scrim');
  page.hidden = false;
  scrim.hidden = false;
  renderAddressPage();
  // Un frame con el ancho de la columna (258px) y luego .open lo expande
  // deslizándose hasta dos tercios de la pantalla.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    page.classList.add('open');
    scrim.classList.add('open');
  }));
  $('address-page-btn').setAttribute('aria-expanded', 'true');
  $('ap-search').focus();
}
function closeAddressPage() {
  const page = $('address-page');
  if (page.hidden) return;
  const scrim = $('address-page-scrim');
  page.classList.remove('open');
  scrim.classList.remove('open');
  $('address-page-btn').setAttribute('aria-expanded', 'false');
  clearTimeout(addressPageCloseTimer);
  addressPageCloseTimer = setTimeout(() => {
    page.hidden = true;
    scrim.hidden = true;
  }, 360);
}
$('address-page-btn').addEventListener('click', openAddressPage);
$('ap-back').addEventListener('click', closeAddressPage);
$('address-page-scrim').addEventListener('click', closeAddressPage);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || $('address-page').hidden) return;
  if (document.querySelector('dialog[open]')) return; // Esc cierra primero el diálogo
  closeAddressPage();
});
$('ap-search').addEventListener('input', renderAddressPage);
$('ap-new-group').addEventListener('click', () => openGroupDialog(null, null));
$('ap-new-entry').addEventListener('click', () => openEntryDialog());

// ---------- Importar / exportar la libreta en JSON ----------
// El archivo lleva grupos, subgrupos y ordenadores. Las contraseñas solo
// viajan si el usuario lo pide y dentro de un sobre cifrado con su frase
// de paso (AES-GCM + PBKDF2; ver address-book-crypto.js). Al exportar se
// elige carpeta con showSaveFilePicker donde exista; si no, descarga
// normal (en la app GTK la intercepta el diálogo nativo de guardar).
function transferStatus(text, isError = false) {
  const el = $('ap-transfer-status');
  el.textContent = text;
  el.classList.toggle('error', isError);
  el.hidden = !text;
}

function clearExportPassphrases() {
  $('export-passphrase').value = '';
  $('export-passphrase-2').value = '';
}
$('ap-export').addEventListener('click', () => {
  transferStatus('');
  $('export-error').textContent = '';
  $('export-secrets').checked = false;
  $('export-passphrase-block').hidden = true;
  $('export-plain-note').hidden = false;
  clearExportPassphrases();
  // Avisar antes de exportar si aquí no se podrá elegir carpeta: en
  // HTTP sobre IP interna no hay showSaveFilePicker (no es contexto
  // seguro) y el archivo irá a la carpeta de descargas.
  $('export-save-note').textContent = saveCapability() === 'download'
    ? 'Ojo: en este navegador/origen no se puede elegir la carpeta '
      + '(hace falta HTTPS, localhost o la app de escritorio), así que '
      + 'el JSON se descargará en tu carpeta de descargas.'
    : 'Podrás elegir la carpeta y el nombre del archivo.';
  $('export-dialog').showModal();
});
$('export-secrets').addEventListener('change', (e) => {
  $('export-passphrase-block').hidden = !e.target.checked;
  $('export-plain-note').hidden = e.target.checked;
  if (e.target.checked) $('export-passphrase').focus();
});
$('export-cancel').addEventListener('click', () => {
  clearExportPassphrases();
  $('export-dialog').close();
});
$('export-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const includeSecrets = $('export-secrets').checked;
  const passphrase = $('export-passphrase').value;
  const errorEl = $('export-error');
  if (includeSecrets && passphrase.length < 8) {
    errorEl.textContent = 'La frase de paso debe tener al menos 8 caracteres.';
    return;
  }
  if (includeSecrets && passphrase !== $('export-passphrase-2').value) {
    errorEl.textContent = 'Las dos frases de paso no coinciden.';
    return;
  }
  $('export-dialog').close();
  clearExportPassphrases();
  const filename = `vnsite-libreta-${new Date().toISOString().slice(0, 10)}.json`;
  const nativeSave = hasNativeSave();
  let handle = null;
  let pickerFailed = false;
  if (!nativeSave) {
    try {
      // Elegir carpeta justo tras el clic, antes de esperas (activación
      // del usuario): pedirla después de cifrar puede perder el gesto.
      handle = await pickSaveHandle(filename);
    } catch (err) {
      if (err.name === 'AbortError') { transferStatus('Exportación cancelada.'); return; }
      handle = null; // sin selector utilizable: descarga normal avisando
      pickerFailed = true;
    }
  }
  try {
    let data;
    if (!includeSecrets) {
      data = await api('/api/address-book/export');
    } else if (hasWebCrypto()) {
      // Cifrado en el cliente: la frase nunca sale del navegador.
      const plain = await api('/api/address-book/export',
        { method: 'POST', body: { includeSecrets: true } });
      data = await encryptAddressBook(plain, passphrase);
    } else {
      // Sin WebCrypto (HTTP en IP interna): cifra el propio servidor.
      data = await api('/api/address-book/export',
        { method: 'POST', body: { includeSecrets: true, passphrase } });
    }
    const text = JSON.stringify(data, null, 2) + '\n';
    let where;
    if (nativeSave) {
      const saved = await saveViaNative(text, filename);
      where = `en «${saved.name || filename}», en la carpeta que elegiste`;
    } else if (handle) {
      await writeToHandle(handle, text);
      where = `en «${handle.name}», en la carpeta que elegiste`;
    } else {
      downloadText(text, filename);
      where = `en tu carpeta de descargas como «${filename}» `
        + '(aquí no se puede elegir carpeta: hace falta HTTPS, '
        + 'localhost o la app de escritorio'
        + (pickerFailed ? '; el selector del navegador falló' : '') + ')';
    }
    transferStatus(includeSecrets
      ? `Libreta exportada cifrada con tu frase de paso, ${where}. Sin esa frase no se puede importar.`
      : `Libreta exportada a JSON, ${where}. Las contraseñas guardadas no se incluyen en el archivo: al importarla en otro sitio habrá que volver a introducirlas.`);
  } catch (err) {
    if (handle?.remove) { try { await handle.remove(); } catch { /* archivo vacío */ } }
    if (err.name === 'AbortError') { transferStatus('Exportación cancelada.'); return; }
    transferStatus(`No se pudo exportar: ${err.message}`, true);
  }
});

// Pide la frase de paso de un archivo cifrado; null si cancela.
function askImportPassphrase() {
  return new Promise((resolve) => {
    const dlg = $('import-passphrase-dialog');
    $('import-passphrase').value = '';
    $('import-passphrase-error').textContent = '';
    const done = (value) => {
      $('import-passphrase').value = '';
      dlg.close();
      resolve(value);
    };
    $('import-passphrase-cancel').onclick = () => done(null);
    $('import-passphrase-form').onsubmit = (e) => {
      e.preventDefault();
      const value = $('import-passphrase').value;
      if (!value) {
        $('import-passphrase-error').textContent = 'Introduce la frase de paso.';
        return;
      }
      done(value);
    };
    dlg.showModal();
    $('import-passphrase').focus();
  });
}

$('ap-import').addEventListener('click', () => $('ap-import-file').click());
$('ap-import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  transferStatus('Importando…');
  $('ap-import').disabled = true;
  // Un frame para que el aviso se pinte antes de parsear el archivo.
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  let data;
  try { data = JSON.parse(await file.text()); }
  catch { $('ap-import').disabled = false; transferStatus('Ese archivo no es un JSON válido; no se ha importado nada.', true); return; }
  let body = data;
  if (isEncryptedExport(data)) {
    const passphrase = await askImportPassphrase();
    if (passphrase === null) { $('ap-import').disabled = false; transferStatus('Importación cancelada.'); return; }
    if (hasWebCrypto()) {
      try { body = await decryptAddressBook(data, passphrase); }
      catch (err) { $('ap-import').disabled = false; transferStatus(err.message, true); return; }
    } else {
      body = { data, passphrase }; // descifra el servidor
    }
  }
  try {
    const r = await api('/api/address-book/import', { method: 'POST', body });
    await loadEntries();
    const parts = [`${r.entriesImported} ${r.entriesImported === 1 ? 'ordenador importado' : 'ordenadores importados'}`];
    if (r.groupsCreated) parts.push(`${r.groupsCreated} ${r.groupsCreated === 1 ? 'grupo nuevo' : 'grupos nuevos'}`);
    if (r.entriesSkipped) parts.push(`${r.entriesSkipped} ${r.entriesSkipped === 1 ? 'duplicado saltado' : 'duplicados saltados'}`);
    transferStatus(`Importación terminada: ${parts.join(', ')}. Lo que ya tenías no se ha tocado.`);
  } catch (err) { transferStatus(`No se importó nada: ${err.message}`, true); }
  finally { $('ap-import').disabled = false; }
});

function apButton(label, title, onClick, danger = false) {
  const b = document.createElement('button');
  b.type = 'button'; b.textContent = label; b.title = title;
  if (danger) b.className = 'danger';
  b.addEventListener('click', onClick);
  return b;
}

function renderAddressPage() {
  const page = $('address-page');
  if (!page || page.hidden) return;
  const filter = $('ap-search').value.trim();
  const { roots, ungrouped } = buildTree(groups, entries, filter);
  $('ap-summary').textContent =
    `${entries.length} ${entries.length === 1 ? 'ordenador' : 'ordenadores'} · ` +
    `${groups.length} ${groups.length === 1 ? 'grupo' : 'grupos'}`;
  $('ap-empty').hidden = !(entries.length === 0 && groups.length === 0);
  const tree = $('ap-tree');
  tree.innerHTML = '';
  // Buscando, presupuesto global de filas: se filtra en memoria y solo
  // se pintan las primeras coincidencias; afinar la búsqueda da el resto.
  const budget = filter ? { rows: ROW_LIMIT } : null;
  for (const node of roots) tree.appendChild(renderGroupNode(node, filter, budget));
  if (ungrouped.length) {
    const title = document.createElement('h2');
    title.className = 'ap-ungrouped-title';
    title.textContent = groups.length ? 'Sin grupo' : 'Ordenadores';
    tree.appendChild(title);
    const key = 'ungrouped';
    const limit = budget ? Math.max(0, budget.rows) : (shownByGroup.get(key) || ROW_LIMIT);
    const { items, remaining } = pageOf(ungrouped, limit);
    for (const entry of items) tree.appendChild(renderEntryRow(entry));
    if (budget) budget.rows -= items.length;
    if (remaining && !budget) {
      tree.appendChild(moreButton(remaining, () => {
        shownByGroup.set(key, limit + ROW_LIMIT); renderAddressPage();
      }));
    }
  }
  if (budget && budget.rows <= 0) {
    const note = document.createElement('p');
    note.className = 'ap-no-results';
    note.textContent = 'Hay más coincidencias: afina la búsqueda para verlas.';
    tree.appendChild(note);
  }
  if (filter && roots.length === 0 && ungrouped.length === 0) {
    const none = document.createElement('p');
    none.className = 'ap-no-results';
    none.textContent = `Nada coincide con «${filter}».`;
    tree.appendChild(none);
  }
}

function renderGroupNode(node, filter, budget = null) {
  const { group } = node;
  const wrap = document.createElement('div');
  wrap.className = 'ap-group';
  const head = document.createElement('div');
  head.className = 'ap-group-head';
  const large = isLargeAddressBook(entries.length);
  const collapsed = !filter && groupCollapsed(
    { large, collapsed: collapsedGroups, expanded: expandedGroups, groupId: group.id });
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'ap-toggle' + (collapsed ? ' closed' : '');
  toggle.textContent = '▾';
  toggle.title = collapsed ? 'Desplegar grupo' : 'Plegar grupo';
  toggle.setAttribute('aria-expanded', String(!collapsed));
  toggle.addEventListener('click', () => {
    if (collapsed) { expandedGroups.add(group.id); collapsedGroups.delete(group.id); }
    else { expandedGroups.delete(group.id); collapsedGroups.add(group.id); }
    saveCollapsed();
    renderAddressPage();
  });
  const folder = document.createElement('span');
  folder.className = 'ap-folder';
  folder.innerHTML = '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
  const name = document.createElement('span');
  name.className = 'ap-group-name';
  name.textContent = group.name;
  name.title = groupPath(groups, group.id);
  const count = document.createElement('span');
  count.className = 'ap-count';
  count.textContent = String(node.total);
  count.title = `${node.total} ${node.total === 1 ? 'ordenador' : 'ordenadores'} en este grupo y sus subgrupos`;
  const actions = document.createElement('div');
  actions.className = 'ap-group-actions';
  actions.append(
    apButton('+ Subgrupo', `Crear un subgrupo dentro de «${group.name}»`,
      () => openGroupDialog(null, group.id)),
    apButton('+ PC', `Añadir un ordenador en «${group.name}»`,
      () => openEntryDialog(null, { groupId: group.id })),
    apButton('Renombrar', 'Renombrar o mover este grupo',
      () => openGroupDialog(group, group.parentId)),
    apButton('Borrar', 'Borrar el grupo (no se pierde nada)', async () => {
      if (!confirm(`¿Borrar el grupo «${group.name}»?\n\nSus subgrupos y ordenadores no se borran: ` +
        'suben al grupo padre o quedan sin grupo.')) return;
      await api(`/api/groups/${group.id}`, { method: 'DELETE' })
        .catch((err) => setStatus(err.message, 'error'));
      loadEntries();
    }, true),
  );
  head.append(toggle, folder, name, count, actions);
  wrap.appendChild(head);
  // Perezoso: un grupo plegado no crea subgrupos ni filas en el DOM
  // hasta desplegarlo. Con miles de ordenadores esto es la diferencia
  // entre abrir al instante y parecer colgada.
  if (collapsed) return wrap;
  const children = document.createElement('div');
  children.className = 'ap-children';
  for (const child of node.children) children.appendChild(renderGroupNode(child, filter, budget));
  const key = group.id;
  const limit = budget ? Math.max(0, budget.rows) : (shownByGroup.get(key) || ROW_LIMIT);
  const { items, remaining } = pageOf(node.entries, limit);
  for (const entry of items) children.appendChild(renderEntryRow(entry));
  if (budget) budget.rows -= items.length;
  if (remaining && !budget) {
    children.appendChild(moreButton(remaining, () => {
      shownByGroup.set(key, limit + ROW_LIMIT); renderAddressPage();
    }));
  }
  if (node.children.length === 0 && node.entries.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'ap-no-results';
    empty.textContent = 'Grupo vacío: añade un subgrupo o un PC.';
    children.appendChild(empty);
  }
  wrap.appendChild(children);
  return wrap;
}

function renderEntryRow(entry) {
  const row = document.createElement('div');
  row.className = 'ap-entry';
  const pill = document.createElement('span');
  pill.className = `proto-pill ${entry.protocol}`;
  pill.textContent = entry.protocol.toUpperCase();
  const main = document.createElement('div');
  main.className = 'ap-entry-main';
  const name = document.createElement('div');
  name.className = 'ap-entry-name';
  name.textContent = entry.name;
  name.title = entry.name;
  const sub = document.createElement('div');
  sub.className = 'ap-entry-sub';
  sub.textContent = `${entry.host}:${entry.port}`
    + (entry.username ? ` · ${entry.username}` : '')
    + (entry.hasKey ? ' · 🔑 clave' : entry.hasPassword ? ' · 🔒 contraseña' : '');
  main.append(name, sub);
  const star = document.createElement('button');
  star.type = 'button';
  star.className = 'ab-star' + (entry.favorite ? ' fav' : '');
  star.textContent = entry.favorite ? '★' : '☆';
  star.title = entry.favorite ? 'Quitar de favoritos' : 'Marcar favorito';
  star.addEventListener('click', async () => {
    await api(`/api/entries/${entry.id}`, { method: 'PUT',
      body: { ...entry, favorite: !entry.favorite, groupId: entry.groupId ?? null } })
      .catch((err) => setStatus(err.message, 'error'));
    loadEntries();
  });
  const move = document.createElement('select');
  move.className = 'ap-move';
  move.title = 'Mover a otro grupo';
  move.setAttribute('aria-label', `Grupo de ${entry.name}`);
  // Opciones perezosas: con cientos de grupos, crearlas todas en cada
  // fila multiplica el DOM. Se rellena al primer uso.
  const current = document.createElement('option');
  current.value = entry.groupId ?? '';
  current.textContent = entry.groupId ? groupPath(groups, entry.groupId) : 'Sin grupo';
  current.selected = true;
  move.appendChild(current);
  let moveFilled = false;
  const fillMove = () => {
    if (moveFilled) return;
    moveFilled = true;
    fillGroupSelect(move, entry.groupId);
  };
  move.addEventListener('focus', fillMove);
  move.addEventListener('mousedown', fillMove);
  move.addEventListener('change', async () => {
    await api(`/api/entries/${entry.id}`, { method: 'PUT',
      body: { ...entry, groupId: move.value ? Number(move.value) : null } })
      .catch((err) => setStatus(err.message, 'error'));
    loadEntries();
  });
  const connect = document.createElement('button');
  connect.type = 'button';
  connect.className = 'ap-connect';
  connect.textContent = 'Conectar';
  connect.addEventListener('click', () => { closeAddressPage(); connectEntry(entry); });
  const actions = document.createElement('div');
  actions.className = 'ap-entry-actions';
  actions.append(
    apButton('Editar', 'Editar este ordenador', () => openEntryDialog(entry)),
    apButton('Borrar', 'Borrar de la libreta', async () => {
      if (!confirm(`¿Borrar «${entry.name}» de tu libreta?`)) return;
      await api(`/api/entries/${entry.id}`, { method: 'DELETE' })
        .catch((err) => setStatus(err.message, 'error'));
      loadEntries();
    }, true),
  );
  row.append(pill, main, star, move, connect, actions);
  return row;
}

// Diálogo de grupo (nuevo / subgrupo / renombrar y mover)
let editingGroupId = null;
function openGroupDialog(group = null, parentId = null) {
  editingGroupId = group ? group.id : null;
  $('group-title').textContent = group ? `Grupo: ${group.name}`
    : parentId ? 'Nuevo subgrupo' : 'Nuevo grupo';
  $('group-name').value = group ? group.name : '';
  fillGroupSelect($('group-parent'),
    group ? group.parentId : parentId, editingGroupId, '— Nivel principal —');
  $('group-error').textContent = '';
  $('group-dialog').showModal();
  $('group-name').focus();
}
$('group-cancel').addEventListener('click', () => $('group-dialog').close());
$('group-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {
    name: $('group-name').value.trim(),
    parentId: $('group-parent').value ? Number($('group-parent').value) : null,
  };
  try {
    if (editingGroupId) await api(`/api/groups/${editingGroupId}`, { method: 'PUT', body });
    else await api('/api/groups', { method: 'POST', body });
    $('group-dialog').close();
    loadEntries();
  } catch (err) { $('group-error').textContent = err.message; }
});

// ---------- Admin: gestión de usuarios ----------
async function loadAdminUsers() {
  const { users } = await api('/api/admin/users');
  const list = $('admin-list');
  list.innerHTML = '';
  for (const u of users) {
    const row = document.createElement('div'); row.className = 'admin-row';
    const name = document.createElement('input'); name.type = 'text'; name.value = u.username;
    name.title = 'Nombre de usuario';
    const role = document.createElement('select');
    for (const r of ['user', 'admin']) {
      const opt = document.createElement('option'); opt.value = r;
      opt.textContent = r === 'admin' ? 'Admin' : 'Usuario';
      opt.selected = u.role === r; role.appendChild(opt);
    }
    const pass = document.createElement('input'); pass.type = 'password';
    pass.placeholder = 'Nueva contraseña'; pass.autocomplete = 'new-password';
    const save = document.createElement('button'); save.type = 'button'; save.textContent = 'Guardar';
    save.addEventListener('click', async () => {
      $('admin-error').textContent = '';
      try {
        await api(`/api/admin/users/${u.id}`, { method: 'PUT', body: {
          username: name.value.trim(), role: role.value,
          password: pass.value || undefined } });
        pass.value = '';
        setStatus(`Usuario ${name.value.trim()} actualizado`, 'ok');
        loadAdminUsers();
      } catch (err) { $('admin-error').textContent = err.message; }
    });
    const del = document.createElement('button'); del.type = 'button';
    del.className = 'danger'; del.textContent = 'Borrar';
    del.disabled = currentUser && u.id === currentUser.id;
    del.addEventListener('click', async () => {
      if (!confirm(`¿Borrar la cuenta «${u.username}» y su libreta?`)) return;
      try { await api(`/api/admin/users/${u.id}`, { method: 'DELETE' }); loadAdminUsers(); }
      catch (err) { $('admin-error').textContent = err.message; }
    });
    row.append(name, role, pass, save, del);
    list.appendChild(row);
  }
}
$('admin-btn').addEventListener('click', async () => {
  $('admin-error').textContent = '';
  $('admin-dialog').showModal();
  try { await loadAdminUsers(); } catch (err) { $('admin-error').textContent = err.message; }
});
$('admin-close').addEventListener('click', () => $('admin-dialog').close());
$('admin-create').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('admin-error').textContent = '';
  try {
    await api('/api/admin/users', { method: 'POST', body: {
      username: $('admin-new-username').value.trim(),
      password: $('admin-new-password').value,
      role: $('admin-new-role').value } });
    $('admin-new-username').value = ''; $('admin-new-password').value = '';
    loadAdminUsers();
  } catch (err) { $('admin-error').textContent = err.message; }
});

initAuth();

// ---------- SSH: terminal (xterm.js) + explorador SFTP ----------
let xtermLib = null;
async function loadXterm() {
  if (!xtermLib) {
    if (!document.querySelector('link[data-xterm]')) {
      const link = document.createElement('link');
      link.rel = 'stylesheet'; link.href = '/xterm/css/xterm.css'; link.dataset.xterm = '1';
      document.head.appendChild(link);
    }
    const [termMod, fitMod] = await Promise.all([
      import('/xterm/lib/xterm.mjs'),
      import('/xterm-fit/lib/addon-fit.mjs'),
    ]);
    xtermLib = { Terminal: termMod.Terminal, FitAddon: fitMod.FitAddon };
  }
  return xtermLib;
}

const fmtSize = (n) => n < 1024 ? `${n} B`
  : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB`
  : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB`
  : `${(n / 1024 ** 3).toFixed(2)} GB`;

async function connectSsh(host, port, username = '', password = '', name = '', privateKey = '', passphrase = '', entryId = null) {
  const el = document.createElement('div');
  el.className = 'screen';
  el.innerHTML = `
    <div class="ssh-layout">
      <div class="ssh-term"></div>
      <aside class="file-explorer" aria-label="Explorador de archivos">
        <div class="fe-head"><h3>Archivos</h3>
          <button type="button" class="fe-mkdir" title="Nueva carpeta">+ Carpeta</button>
          <button type="button" class="fe-upload" title="Subir un archivo a esta carpeta">⬆ Subir</button>
          <input type="file" class="fe-file" hidden>
        </div>
        <div class="fe-path">
          <button type="button" class="fe-up" title="Carpeta superior">⬆</button>
          <span class="fe-crumbs"></span>
        </div>
        <label class="fe-follow" title="Sincroniza terminal y explorador en ambos sentidos: cd en la terminal mueve el explorador, y pinchar una carpeta hace cd en la terminal">
          <input type="checkbox" class="fe-follow-check" checked> Terminal sync
        </label>
        <div class="fe-list"></div>
        <div class="fe-status"></div>
      </aside>
    </div>`;
  screensEl.appendChild(el);

  const session = {
    id: nextId++, protocol: 'ssh', host, port,
    label: name ? `${name} · SSH ${host}:${port}` : `SSH ${host}:${port}`,
    name: name || '', username, password, privateKey, passphrase,
    desktopName: '', el, rfb: null, rdp: null, ws: null, term: null, fitAddon: null,
    connected: false, closing: false, screenIndex: 0, screenCount: 1,
    viewOnly: false, quality: Number($('quality').value),
    statusText: `Conectando por SSH a ${host}:${port}…`, statusKind: '',
    cwd: '/', opSeq: 1, downloads: new Map(),
    terminalSync: true, termCwd: null, lastListId: 0, pendingList: null,
  };
  sessions.set(session.id, session);
  activateSession(session.id);

  const fe = {
    list: el.querySelector('.fe-list'),
    crumbs: el.querySelector('.fe-crumbs'),
    status: el.querySelector('.fe-status'),
  };
  const feStatus = (text, isError = false) => {
    fe.status.textContent = text;
    fe.status.className = 'fe-status' + (isError ? ' error' : '');
  };
  const sendWs = (obj) => { if (session.ws && session.ws.readyState === WebSocket.OPEN) session.ws.send(JSON.stringify(obj)); };
  const listDir = (dir, { follow = false, syncCd = false } = {}) => {
    const id = session.opSeq++;
    session.lastListId = id;
    session.pendingList = { id, prevCwd: session.cwd, follow, syncCd };
    session.cwd = dir;
    fe.crumbs.textContent = dir;
    fe.crumbs.title = dir;
    feStatus('Cargando…');
    sendWs({ t: 'list', id, path: dir });
  };
  // Terminal sync, en ambos sentidos:
  // - Terminal → explorador: la shell anuncia su carpeta con OSC 7 en cada
  //   prompt (hook que inyecta el servidor al conectar) y el explorador la
  //   sigue. Al marcar el checkbox, saltamos a la carpeta actual.
  // - Explorador → terminal: al navegar pinchando una carpeta (syncCd), si
  //   el listado sale bien, mandamos un cd a la terminal. Ctrl-U antes
  //   limpia cualquier línea a medias sin matar procesos en primer plano.
  //   Marcamos termCwd de forma optimista para que el eco OSC 7 de ese cd
  //   no vuelva a navegar el explorador (sin bucles); si el cd fallara, el
  //   siguiente prompt lo corrige solo.
  const shellQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  const syncTerminalTo = (dir) => {
    if (!session.terminalSync || !session.connected || dir === session.termCwd) return;
    session.termCwd = dir;
    sendWs({ t: 'input', d: `\x15cd ${shellQuote(dir)}\n` });
  };
  const followCheck = el.querySelector('.fe-follow-check');
  followCheck.addEventListener('change', () => {
    session.terminalSync = followCheck.checked;
    if (session.terminalSync && session.termCwd && session.termCwd !== session.cwd) {
      listDir(session.termCwd, { follow: true });
    }
  });
  const onTermCwd = (dir) => {
    if (!dir || dir === session.termCwd) { session.termCwd = dir || session.termCwd; return; }
    session.termCwd = dir;
    if (session.terminalSync && dir !== session.cwd) listDir(dir, { follow: true });
  };
  const joinPath = (dir, name) => (dir.endsWith('/') ? dir : dir + '/') + name;

  function renderFiles(entries) {
    fe.list.innerHTML = '';
    feStatus(`${entries.length} elementos`);
    for (const entry of entries) {
      const row = document.createElement('button');
      row.type = 'button'; row.className = 'fe-row';
      row.title = entry.name;
      const icon = document.createElement('span'); icon.className = 'fe-icon';
      icon.textContent = entry.isDir ? '📁' : entry.isLink ? '🔗' : '📄';
      const nm = document.createElement('span'); nm.className = 'fe-name'; nm.textContent = entry.name;
      const size = document.createElement('span'); size.className = 'fe-size';
      size.textContent = entry.isDir ? '' : fmtSize(entry.size);
      row.append(icon, nm, size);
      if (entry.isDir) {
        row.addEventListener('click', () => listDir(joinPath(session.cwd, entry.name), { syncCd: true }));
      } else {
        const dl = document.createElement('span'); dl.className = 'fe-dl'; dl.textContent = '⬇';
        dl.title = 'Descargar';
        row.appendChild(dl);
        row.addEventListener('click', () => {
          const id = session.opSeq++;
          session.downloads.set(id, { name: entry.name, chunks: [], size: entry.size, got: 0 });
          feStatus(`Descargando ${entry.name}…`);
          sendWs({ t: 'download', id, path: joinPath(session.cwd, entry.name) });
        });
      }
      fe.list.appendChild(row);
    }
  }

  el.querySelector('.fe-up').addEventListener('click', () => {
    if (session.cwd === '/') return;
    listDir(session.cwd.replace(/\/[^/]+\/?$/, '') || '/', { syncCd: true });
  });
  el.querySelector('.fe-mkdir').addEventListener('click', () => {
    const name = prompt('Nombre de la nueva carpeta:');
    if (!name) return;
    sendWs({ t: 'mkdir', id: session.opSeq++, path: joinPath(session.cwd, name.trim()) });
  });
  const fileInput = el.querySelector('.fe-file');
  el.querySelector('.fe-upload').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    fileInput.value = '';
    if (!file) return;
    if (file.size > 64 * 1024 * 1024) { feStatus('Archivo demasiado grande (máx. 64 MB)', true); return; }
    const id = session.opSeq++;
    feStatus(`Subiendo ${file.name}…`);
    sendWs({ t: 'upload-start', id, path: joinPath(session.cwd, file.name), size: file.size });
    const buf = new Uint8Array(await file.arrayBuffer());
    const CHUNK = 192 * 1024;
    for (let off = 0; off < buf.length; off += CHUNK) {
      let bin = '';
      const slice = buf.subarray(off, off + CHUNK);
      for (let i = 0; i < slice.length; i += 8192) bin += String.fromCharCode(...slice.subarray(i, i + 8192));
      sendWs({ t: 'upload-chunk', id, d: btoa(bin) });
    }
    sendWs({ t: 'upload-end', id });
  });

  try {
    const { Terminal, FitAddon } = await loadXterm();
    const term = new Terminal({
      cursorBlink: true, fontSize: 14,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      theme: { background: '#000000', foreground: '#eef2f8' },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    // OSC 7: file://host/ruta que anuncia la shell en cada prompt.
    term.parser.registerOscHandler(7, (data) => {
      const m = /^file:\/\/[^/]*(\/.*)$/.exec(data || '');
      if (m) {
        let dir = m[1];
        try { dir = decodeURIComponent(dir); } catch { /* ruta tal cual */ }
        onTermCwd(dir);
      }
      return true;
    });
    term.open(el.querySelector('.ssh-term'));
    session.term = term; session.fitAddon = fitAddon;
    // OSC 7: file://host/ruta que emite el hook de la shell en cada prompt.
    term.parser.registerOscHandler(7, (data) => {
      const m = /^file:\/\/[^/]*(\/.*)$/.exec(data);
      if (m) {
        let dir = m[1];
        try { dir = decodeURIComponent(dir); } catch { /* ruta sin codificar */ }
        onTermCwd(dir);
      }
      return true;
    });
    requestAnimationFrame(() => { try { fitAddon.fit(); } catch {} });

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ssh`);
    session.ws = ws;
    ws.addEventListener('open', () => {
      sendWs({ t: 'connect', host, port: Number(port), username, password,
        privateKey, passphrase, entryId, cols: term.cols, rows: term.rows });
    });
    term.onData((d) => sendWs({ t: 'input', d }));
    term.onResize(({ cols, rows }) => sendWs({ t: 'resize', cols, rows }));
    new ResizeObserver(() => { if (session.id === activeId) { try { fitAddon.fit(); } catch {} } })
      .observe(el.querySelector('.ssh-term'));

    ws.addEventListener('message', (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      switch (msg.t) {
        case 'ready':
          session.connected = true;
          session.statusText = `Conectado por SSH a ${host}:${port}`;
          session.statusKind = 'ok';
          updateUI();
          if (session.id === activeId) term.focus();
          if (msg.hasSftp) listDir(msg.home || '/');
          else feStatus('Este servidor no ofrece SFTP', true);
          break;
        case 'output': term.write(msg.d); break;
        case 'error':
          session.connected = false;
          session.statusText = msg.message;
          session.statusKind = 'error';
          term.write(`\r\n\x1b[31m${msg.message}\x1b[0m\r\n`);
          updateUI();
          break;
        case 'close':
          if (!session.closing && session.connected) {
            session.connected = false;
            session.statusText = `Sesión SSH terminada en ${session.label}`;
            session.statusKind = '';
            updateUI();
          }
          break;
        case 'list': {
          if (msg.id !== session.lastListId) break; // respuesta vieja
          const pending = session.pendingList;
          session.pendingList = null;
          if (msg.path) {
            session.cwd = msg.path;
            fe.crumbs.textContent = msg.path;
            fe.crumbs.title = msg.path;
          }
          renderFiles(msg.entries);
          // Navegación pinchando en el explorador: la terminal sigue.
          if (pending && pending.syncCd) syncTerminalTo(session.cwd);
          break;
        }
        case 'op-error': {
          const pending = session.pendingList;
          if (pending && msg.id === pending.id) {
            session.pendingList = null;
            if (pending.follow) {
              // La carpeta de la terminal no se puede listar: nos quedamos
              // donde estábamos, sin dar la lata con errores.
              session.cwd = pending.prevCwd;
              fe.crumbs.textContent = pending.prevCwd;
              fe.crumbs.title = pending.prevCwd;
              feStatus('');
              break;
            }
          }
          feStatus(msg.message, true);
          break;
        }
        case 'mkdir-ok': listDir(session.cwd); break;
        case 'upload-ok': feStatus('Archivo subido ✓'); listDir(session.cwd); break;
        case 'download-start': break;
        case 'download-chunk': {
          const dl = session.downloads.get(msg.id);
          if (dl) {
            const bin = atob(msg.d);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            dl.chunks.push(bytes); dl.got += bytes.length;
            feStatus(`Descargando ${dl.name}… ${fmtSize(dl.got)} / ${fmtSize(dl.size)}`);
          }
          break;
        }
        case 'download-end': {
          const dl = session.downloads.get(msg.id);
          if (dl) {
            session.downloads.delete(msg.id);
            const url = URL.createObjectURL(new Blob(dl.chunks));
            const a = document.createElement('a');
            a.href = url; a.download = dl.name; a.click();
            setTimeout(() => URL.revokeObjectURL(url), 5000);
            feStatus(`Descargado ${dl.name} ✓`);
          }
          break;
        }
      }
    });
    ws.addEventListener('close', () => {
      if (!session.closing && session.connected) {
        session.connected = false;
        session.statusText = `Conexión SSH cerrada en ${session.label}`;
        session.statusKind = '';
        updateUI();
      }
    });
  } catch (err) {
    session.statusText = `No se pudo iniciar SSH: ${err.message}`;
    session.statusKind = 'error';
    updateUI();
  }
}
