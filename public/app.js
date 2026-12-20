import RFB from '/novnc/core/rfb.js';

const $ = (id) => document.getElementById(id);
const form = $('connect-form');
const statusEl = $('status');
const screenEl = $('screen');
const placeholder = $('placeholder');
const dialog = $('credentials-dialog');

let rfb = null;

function setStatus(text, kind = '') {
  statusEl.textContent = text;
  statusEl.className = kind;
}

function setConnectedUI(connected) {
  $('connect-btn').disabled = connected;
  $('disconnect-btn').disabled = !connected;
  $('cad-btn').disabled = !connected;
  $('fullscreen-btn').disabled = !connected;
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
$('view-only').addEventListener('change', (e) => { if (rfb) rfb.viewOnly = e.target.checked; });
$('cad-btn').addEventListener('click', () => { if (rfb) rfb.sendCtrlAltDel(); });
$('fullscreen-btn').addEventListener('click', () => {
  const el = $('screen-wrap');
  if (document.fullscreenElement) document.exitFullscreen();
  else el.requestFullscreen();
});
