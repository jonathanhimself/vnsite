import RFB from '/novnc/core/rfb.js';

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
  const preset = QUALITY_PRESETS[session.quality] || QUALITY_PRESETS[6];
  session.rfb.qualityLevel = preset.quality;
  session.rfb.compressionLevel = preset.compression;
}

function setStatus(text, kind = '') {
  statusEl.textContent = text;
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
  if (!session || !session.connected || session.screenCount < 2) { bar.hidden = true; return; }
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
  if (!session || !session.rfb) return;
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
    document.title = 'vnsite — Cliente VNC web';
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
  if (session.connected) session.rfb.focus();
}

function closeSession(id) {
  const session = sessions.get(id);
  if (!session) return;
  session.closing = true;
  try { session.rfb.disconnect(); } catch { /* ya estaba cerrada */ }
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
    dialog.showModal();
    (needUser ? $('cred-username') : $('cred-password')).focus();
  });
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const host = $('host').value.trim();
  const port = $('port').value.trim() || '5900';
  if (!host) return;

  // Si ya hay una sesión con ese destino, simplemente pasamos a ella.
  for (const session of sessions.values()) {
    if (session.host === host && session.port === port) {
      activateSession(session.id);
      return;
    }
  }

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/websockify?host=${encodeURIComponent(host)}&port=${encodeURIComponent(port)}`;

  const credentials = {};
  if ($('username').value) credentials.username = $('username').value;
  if ($('password').value) credentials.password = $('password').value;

  const el = document.createElement('div');
  el.className = 'screen';
  screensEl.appendChild(el);

  const session = {
    id: nextId++,
    host,
    port,
    label: `${host}:${port}`,
    username: $('username').value,
    desktopName: '',
    el,
    rfb: null,
    connected: false,
    closing: false,
    screenIndex: 0,
    screenCount: 1,
    viewOnly: $('view-only').checked,
    quality: Number($('quality').value),
    statusText: `Conectando a ${host}:${port}…`,
    statusKind: '',
  };
  sessions.set(session.id, session);

  const rfb = new RFB(el, url, { credentials, shared: true });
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
});

$('disconnect-btn').addEventListener('click', () => {
  if (activeId !== null) closeSession(activeId);
});
$('view-only').addEventListener('change', (e) => {
  const session = active();
  if (!session) return;
  session.viewOnly = e.target.checked;
  session.rfb.viewOnly = session.viewOnly;
});
$('cad-btn').addEventListener('click', () => {
  const session = active();
  if (session && session.connected) session.rfb.sendCtrlAltDel();
});
$('fullscreen-btn').addEventListener('click', () => {
  const el = $('screen-wrap');
  if (document.fullscreenElement) document.exitFullscreen();
  else el.requestFullscreen();
});
window.addEventListener('resize', () => {
  const session = active();
  if (!session || !session.connected || session.screenIndex === 0) return;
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
