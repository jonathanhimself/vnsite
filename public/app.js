import RFB from '/novnc/core/rfb.js';

const $ = (id) => document.getElementById(id);
const form = $('connect-form');
const statusEl = $('status');
const screenEl = $('screen');
const placeholder = $('placeholder');
const dialog = $('credentials-dialog');

let rfb = null;
let screenIndex = 0; // 0 = todas las pantallas; 1..n = una pantalla concreta
let screenCount = 1;

function detectScreens() {
  if (!rfb || !rfb._fbWidth || !rfb._fbHeight) return 1;
  // Un escritorio mucho más ancho que un monitor 16:9 casi seguro son
  // varios monitores en fila (p. ej. 3840x1080 = 2 x 1920x1080).
  const n = Math.round(rfb._fbWidth / (rfb._fbHeight * 16 / 9));
  return Math.max(1, Math.min(n, 4));
}

const ALL_SCREENS_ICON = '<svg width="22" height="16" viewBox="0 0 22 16" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="1" y="2" width="9" height="9" rx="1.5"/><rect x="12" y="2" width="9" height="9" rx="1.5"/><path d="M5.5 11v2.5M16.5 11v2.5M3 15h5M14 15h5" stroke-linecap="round"/></svg>';

function renderScreenSwitcher() {
  const bar = $('screen-switcher');
  bar.innerHTML = '';
  if (!rfb || screenCount < 2) { bar.hidden = true; return; }
  bar.hidden = false;
  const makeBtn = (index, content, title) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = content;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.setAttribute('aria-pressed', String(screenIndex === index));
    if (screenIndex === index) b.classList.add('active');
    b.addEventListener('click', () => {
      screenIndex = index;
      applyScreen();
      if (rfb) rfb.focus();
    });
    bar.appendChild(b);
  };
  makeBtn(0, ALL_SCREENS_ICON, 'Todas las pantallas');
  for (let i = 1; i <= screenCount; i++) makeBtn(i, String(i), `Pantalla ${i}`);
}

function applyScreen() {
  if (!rfb) { renderScreenSwitcher(); return; }
  screenCount = detectScreens();
  if (screenIndex > screenCount) screenIndex = 0;
  renderScreenSwitcher();
  if (screenIndex === 0) {
    rfb.clipViewport = false;
    rfb.scaleViewport = true;
    return;
  }
  const display = rfb._display;
  const screenW = Math.round(rfb._fbWidth / screenCount);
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
  display.viewportChangePos((screenIndex - 1) * screenW - vp.x, -vp.y);
}

function setStatus(text, kind = '') {
  statusEl.textContent = text;
  statusEl.className = kind;
}

function setConnectedUI(connected) {
  $('connect-btn').disabled = connected;
  $('disconnect-btn').disabled = !connected;
  $('cad-btn').disabled = !connected;
  $('fullscreen-btn').disabled = !connected;
  if (!connected) { screenIndex = 0; screenCount = 1; renderScreenSwitcher(); }
  placeholder.style.display = connected ? 'none' : 'block';
}

function askCredentials(types) {
  return new Promise((resolve) => {
    const needUser = types.includes('username');
    const needPass = types.includes('password');
    $('cred-username-row').style.display = needUser ? 'block' : 'none';
    $('cred-password-row').style.display = needPass ? 'block' : 'none';
    $('cred-username').value = $('username').value;
    $('cred-password').value = '';
    $('credentials-text').textContent =
      needUser && needPass ? 'Introduce usuario y contraseña VNC.'
      : needUser ? 'Introduce el usuario VNC.'
      : 'Introduce la contraseña VNC.';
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

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/websockify?host=${encodeURIComponent(host)}&port=${encodeURIComponent(port)}`;

  const credentials = {};
  if ($('username').value) credentials.username = $('username').value;
  if ($('password').value) credentials.password = $('password').value;

  setStatus(`Conectando a ${host}:${port}…`);
  rfb = new RFB(screenEl, url, { credentials, shared: true });
  rfb.scaleViewport = true;
  rfb.resizeSession = false;
  rfb.viewOnly = $('view-only').checked;
  rfb.focusOnClick = true;

  rfb.addEventListener('connect', () => {
    setStatus(`Conectado a ${host}:${port}`, 'ok');
    setConnectedUI(true);
    screenIndex = 0;
    applyScreen();
    rfb.focus();
  });

  rfb.addEventListener('disconnect', (e) => {
    const clean = e.detail && e.detail.clean;
    setStatus(clean ? 'Desconectado' : 'Conexión perdida o rechazada (revisa IP, puerto y contraseña)', clean ? '' : 'error');
    setConnectedUI(false);
    rfb = null;
  });

  rfb.addEventListener('credentialsrequired', async (e) => {
    const types = (e.detail && e.detail.types) || ['password'];
    // If the form already had what the server asks for, noVNC would not
    // have fired this; ask the user now, during the handshake.
    const entered = await askCredentials(types);
    if (!entered) {
      setStatus('Conexión cancelada: faltan credenciales', 'error');
      rfb.disconnect();
      return;
    }
    if (entered.username) $('username').value = entered.username;
    rfb.sendCredentials(entered);
  });

  rfb.addEventListener('securityfailure', (e) => {
    const reason = e.detail && e.detail.reason ? `: ${e.detail.reason}` : '';
    setStatus(`Fallo de seguridad/autenticación${reason}`, 'error');
  });

  rfb.addEventListener('desktopname', (e) => {
    document.title = `vnsite — ${e.detail.name}`;
  });
});

$('disconnect-btn').addEventListener('click', () => { if (rfb) rfb.disconnect(); });
window.addEventListener('resize', () => {
  if (!rfb || screenIndex === 0) return;
  // noVNC reajusta su viewport en un requestAnimationFrame tras el resize;
  // reaplicamos la vista de una pantalla justo después de ese reajuste.
  requestAnimationFrame(() => requestAnimationFrame(() => applyScreen()));
});
$('view-only').addEventListener('change', (e) => { if (rfb) rfb.viewOnly = e.target.checked; });
$('cad-btn').addEventListener('click', () => { if (rfb) rfb.sendCtrlAltDel(); });
$('fullscreen-btn').addEventListener('click', () => {
  const el = $('screen-wrap');
  if (document.fullscreenElement) document.exitFullscreen();
  else el.requestFullscreen();
});
