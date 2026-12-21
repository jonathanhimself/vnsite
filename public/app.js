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
  $('files-btn').disabled = !connected;
  $('view-only').checked = session ? session.viewOnly : false;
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
    password: $('password').value,
    desktopName: '',
    el,
    rfb: null,
    connected: false,
    closing: false,
    screenIndex: 0,
    screenCount: 1,
    viewOnly: $('view-only').checked,
    statusText: `Conectando a ${host}:${port}…`,
    statusKind: '',
  };
  sessions.set(session.id, session);

  const rfb = new RFB(el, url, { credentials, shared: true });
  session.rfb = rfb;
  rfb.scaleViewport = true;
  rfb.resizeSession = false;
  rfb.viewOnly = session.viewOnly;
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

// --- Explorador de archivos (TightVNC FT) ---
let filesPath = '';
let filesOpen = false;

function ftHeaders(session) {
  return { 'x-vnc-password': session.password || '' };
}
function ftUrl(session, action, path) {
  return `/api/ft/${action}?host=${encodeURIComponent(session.host)}&port=${session.port}&path=${encodeURIComponent(path)}`;
}
function joinPath(base, name) {
  if (!base) return name;
  return base.replace(/[\\/]+$/, '') + '\\' + name;
}
function fmtSize(n) {
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

async function loadFiles(path) {
  const session = active();
  const list = $('files-list');
  const status = $('files-status');
  if (!session) return;
  filesPath = path;
  $('files-path').textContent = path || 'Raíz (unidades)';
  list.innerHTML = '<div class="files-empty">Cargando…</div>';
  status.textContent = '';
  try {
    const res = await fetch(ftUrl(session, 'list', path), { headers: ftHeaders(session) });
    const data = await res.json();
    if (!data.supported) {
      list.innerHTML = `<div class="files-empty">Este PC no permite intercambio de archivos por VNC.<br>${data.reason || ''}</div>`;
      return;
    }
    if (data.error) {
      list.innerHTML = `<div class="files-empty">${data.error}</div>`;
      return;
    }
    list.innerHTML = '';
    if (path) {
      const up = document.createElement('button');
      up.className = 'file-row';
      up.innerHTML = '<span class="file-icon">↩</span><span class="file-name">..</span>';
      up.addEventListener('click', () => {
        const parent = path.replace(/[\\/]+$/, '').split(/[\\/]/).slice(0, -1).join('\\');
        loadFiles(parent ? parent + '\\' : '');
      });
      list.appendChild(up);
    }
    const entries = (data.entries || []).sort((a, b) =>
      (b.dir - a.dir) || a.name.localeCompare(b.name));
    if (!entries.length) {
      list.innerHTML += '<div class="files-empty">Carpeta vacía.</div>';
    }
    for (const entry of entries) {
      const row = document.createElement('button');
      row.className = 'file-row';
      row.innerHTML = `<span class="file-icon">${entry.dir ? '📁' : '📄'}</span>` +
        `<span class="file-name"></span><span class="file-size">${entry.dir ? '' : fmtSize(entry.size)}</span>`;
      row.querySelector('.file-name').textContent = entry.name;
      row.title = entry.dir ? `Abrir ${entry.name}` : `Descargar ${entry.name}`;
      row.addEventListener('click', async () => {
        if (entry.dir) { loadFiles(joinPath(path, entry.name) + '\\'); return; }
        status.textContent = `Descargando ${entry.name}…`;
        try {
          const r = await fetch(ftUrl(session, 'download', joinPath(path, entry.name)),
            { headers: ftHeaders(session) });
          if (!r.ok) throw new Error((await r.json()).error || 'Error');
          const blob = await r.blob();
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = entry.name;
          a.click();
          URL.revokeObjectURL(a.href);
          status.textContent = 'Descargado.';
        } catch (err) {
          status.textContent = `Error: ${err.message}`;
        }
      });
      list.appendChild(row);
    }
  } catch (err) {
    list.innerHTML = `<div class="files-empty">Error: ${err.message}</div>`;
  }
}

$('files-btn').addEventListener('click', () => {
  filesOpen = !filesOpen;
  $('files-panel').hidden = !filesOpen;
  if (filesOpen) loadFiles(filesPath);
  const session = active();
  if (session && session.connected) {
    requestAnimationFrame(() => requestAnimationFrame(() => applyScreen(session)));
  }
});
$('files-close').addEventListener('click', () => $('files-btn').click());
$('files-refresh').addEventListener('click', () => loadFiles(filesPath));
$('files-input').addEventListener('change', async (e) => {
  const session = active();
  const file = e.target.files[0];
  e.target.value = '';
  if (!session || !file) return;
  const status = $('files-status');
  status.textContent = `Subiendo ${file.name}…`;
  try {
    const res = await fetch(ftUrl(session, 'upload', joinPath(filesPath, file.name)), {
      method: 'POST',
      headers: ftHeaders(session),
      body: file,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Error');
    status.textContent = 'Subido.';
    loadFiles(filesPath);
  } catch (err) {
    status.textContent = `Error: ${err.message}`;
  }
});
