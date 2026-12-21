import { Client } from 'ssh2';
import path from 'node:path';
import { q, decryptSecret } from './db.js';

const MAX_FILE = 64 * 1024 * 1024; // 64 MB subida/descarga

// Puente WebSocket <-> SSH: terminal (shell con PTY) + SFTP para el
// explorador de archivos. Las credenciales llegan en el primer mensaje
// (sesión autenticada de vnsite) o se leen cifradas de la libreta por
// entryId; nunca se registran en logs ni vuelven al navegador.
export function handleSshConnection(ws, user) {
  const conn = new Client();
  let sftp = null;
  let stream = null;
  let closed = false;
  const uploads = new Map();

  const send = (obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };
  const fail = (message) => { send({ t: 'error', message }); closeAll(); };
  function closeAll() {
    if (closed) return; closed = true;
    try { if (stream) stream.close(); } catch {}
    try { conn.end(); } catch {}
    try { ws.close(); } catch {}
  }

  function start(cfg) {
    let host = String(cfg.host || '').trim();
    let port = Number(cfg.port || 22);
    let username = String(cfg.username || '');
    let password = cfg.password ? String(cfg.password) : undefined;
    let privateKey = cfg.privateKey ? String(cfg.privateKey) : undefined;
    let passphrase = cfg.passphrase ? String(cfg.passphrase) : undefined;
    if (cfg.entryId) {
      const entry = q.entryById(Number(cfg.entryId), user.id);
      if (!entry || entry.protocol !== 'ssh') return fail('Entrada SSH no encontrada');
      host = host || entry.host;
      port = cfg.port ? port : entry.port;
      username = username || entry.username || '';
      if (!password) password = decryptSecret(entry.password_enc) || undefined;
      if (!privateKey && entry.ssh_key_enc) {
        try {
          const saved = JSON.parse(decryptSecret(entry.ssh_key_enc));
          privateKey = saved.key || undefined;
          passphrase = passphrase || saved.passphrase || undefined;
        } catch { return fail('La clave guardada no se pudo descifrar'); }
      }
      q.touchEntry(entry.id, user.id);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(host) || host.length > 253
        || !Number.isInteger(port) || port < 1 || port > 65535) {
      return fail('Destino SSH no válido');
    }
    if (!username) return fail('Falta el usuario SSH');

    // Integración con la shell para «Follow terminal»: un hook de prompt
    // que anuncia la carpeta actual con OSC 7 (file://h/ruta) y el
    // navegador lo recoge. Se inyecta una línea al conectar (con espacio
    // inicial para no ensuciar el historial donde se respeta) y la propia
    // línea borra su eco de la pantalla. Solo bash/zsh/fish; cualquier
    // otra shell simplemente no anuncia y el explorador no sigue.
    function cwdHook(shellPath) {
      const name = path.posix.basename(String(shellPath || ''));
      let base = null;
      if (name.includes('bash')) {
        base = ' __v(){ printf \'\\033]7;file://h%s\\007\' "$PWD"; };'
          + 'PROMPT_COMMAND="__v${PROMPT_COMMAND:+;$PROMPT_COMMAND}";__v';
      } else if (name.includes('zsh')) {
        base = ' __v(){ printf \'\\033]7;file://h%s\\007\' "$PWD"; };'
          + 'precmd_functions+=(__v);__v';
      } else if (name.includes('fish')) {
        base = ' function __v --on-event fish_prompt;'
          + ' printf \'\\033]7;file://h%s\\007\' $PWD; end; __v';
      }
      if (!base) return null;
      // Sufijo que borra las líneas que ocupó el eco de esta línea
      // (prompt incluido, ~30 columnas de margen) y deja el cursor donde
      // la shell pintará el siguiente prompt.
      const cols = Math.max(40, Number(cfg.cols) || 120);
      let lines = 1;
      let suffix = '';
      for (let i = 0; i < 3; i++) {
        suffix = `;printf '\\033[${lines}A${'\\033[2K\\033[B'.repeat(lines)}\\033[${lines}A\\r'`;
        const needed = Math.ceil((base.length + suffix.length + 30) / cols);
        if (needed === lines) break;
        lines = needed;
      }
      return base + suffix + '\r';
    }

    function openShell(shellPath) {
      conn.shell({ term: 'xterm-256color', cols: cfg.cols || 120, rows: cfg.rows || 36 },
        (err, shellStream) => {
          if (err) return fail(`No se pudo abrir la terminal: ${err.message}`);
          stream = shellStream;
          stream.on('data', (d) => send({ t: 'output', d: d.toString('utf8') }));
          stream.stderr.on('data', (d) => send({ t: 'output', d: d.toString('utf8') }));
          stream.on('close', () => { send({ t: 'close' }); closeAll(); });
          const hook = cwdHook(shellPath);
          if (hook) {
            // Pequeña espera a que la shell pinte su primer prompt; la
            // entrada queda en el buffer del tty si aún está arrancando.
            setTimeout(() => { if (!closed && stream) { try { stream.write(hook); } catch {} } }, 500);
          }
          conn.sftp((sftpErr, sftpClient) => {
            if (!sftpErr) {
              sftp = sftpClient;
              sftp.realpath('.', (rpErr, home) => {
                send({ t: 'ready', home: rpErr ? '/' : home, hasSftp: true });
              });
            } else {
              send({ t: 'ready', home: '/', hasSftp: false });
            }
          });
        });
    }

    conn.on('ready', () => {
      // Detectar la shell del usuario para inyectar el hook adecuado.
      // Si el exec falla o tarda, se abre la terminal sin integración.
      let opened = false;
      const openOnce = (shellPath) => { if (!opened) { opened = true; openShell(shellPath); } };
      const timer = setTimeout(() => openOnce(''), 2500);
      try {
        conn.exec('printf %s "$SHELL"', (err, execStream) => {
          if (err) { clearTimeout(timer); return openOnce(''); }
          let out = '';
          execStream.on('data', (d) => { out += d.toString('utf8'); });
          execStream.stderr.on('data', () => {});
          execStream.on('close', () => { clearTimeout(timer); openOnce(out.trim()); });
        });
      } catch { clearTimeout(timer); openOnce(''); }
    });
    conn.on('error', (err) => fail(`SSH: ${err.message}`));
    conn.on('close', () => { send({ t: 'close' }); closeAll(); });
    try {
      conn.connect({
        host, port, username, password, privateKey, passphrase,
        readyTimeout: 20000, keepaliveInterval: 30000,
        // Servidores internos con claves de host no verificadas, como el
        // resto de clientes de la casa; la autenticación sigue protegiendo.
        hostVerifier: () => true,
      });
    } catch (err) {
      fail(`SSH: ${err.message}`);
    }
  }

  function opList(id, dir) {
    if (!sftp) return send({ t: 'op-error', id, message: 'SFTP no disponible en este servidor' });
    sftp.readdir(dir, (err, list) => {
      if (err) return send({ t: 'op-error', id, message: err.message });
      const entries = list.map((e) => ({
        name: e.filename,
        isDir: e.longname.startsWith('d'),
        isLink: e.longname.startsWith('l'),
        size: e.attrs.size,
        mtime: e.attrs.mtime * 1000,
      })).sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name));
      send({ t: 'list', id, path: dir, entries });
    });
  }

  function opDownload(id, file) {
    if (!sftp) return send({ t: 'op-error', id, message: 'SFTP no disponible en este servidor' });
    sftp.stat(file, (err, stats) => {
      if (err) return send({ t: 'op-error', id, message: err.message });
      if (stats.size > MAX_FILE) return send({ t: 'op-error', id, message: 'Archivo demasiado grande (máx. 64 MB)' });
      send({ t: 'download-start', id, name: path.posix.basename(file), size: stats.size });
      const rs = sftp.createReadStream(file);
      rs.on('data', (chunk) => send({ t: 'download-chunk', id, d: chunk.toString('base64') }));
      rs.on('end', () => send({ t: 'download-end', id }));
      rs.on('error', (e) => send({ t: 'op-error', id, message: e.message }));
    });
  }

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    switch (msg.t) {
      case 'connect': start(msg); break;
      case 'input': if (stream) stream.write(String(msg.d || '')); break;
      case 'resize':
        if (stream && msg.cols && msg.rows) stream.setWindow(msg.rows, msg.cols, 0, 0);
        break;
      case 'list': opList(msg.id, String(msg.path || '/')); break;
      case 'download': opDownload(msg.id, String(msg.path || '')); break;
      case 'upload-start': {
        if (!sftp) { send({ t: 'op-error', id: msg.id, message: 'SFTP no disponible' }); break; }
        if (Number(msg.size) > MAX_FILE) { send({ t: 'op-error', id: msg.id, message: 'Archivo demasiado grande (máx. 64 MB)' }); break; }
        const wsStream = sftp.createWriteStream(String(msg.path));
        wsStream.on('error', (e) => send({ t: 'op-error', id: msg.id, message: e.message }));
        wsStream.on('close', () => send({ t: 'upload-ok', id: msg.id }));
        uploads.set(msg.id, wsStream);
        break;
      }
      case 'upload-chunk': {
        const up = uploads.get(msg.id);
        if (up) up.write(Buffer.from(String(msg.d || ''), 'base64'));
        break;
      }
      case 'upload-end': {
        const up = uploads.get(msg.id);
        if (up) { up.end(); uploads.delete(msg.id); }
        break;
      }
      case 'mkdir':
        if (!sftp) { send({ t: 'op-error', id: msg.id, message: 'SFTP no disponible' }); break; }
        sftp.mkdir(String(msg.path), (err) => {
          if (err) send({ t: 'op-error', id: msg.id, message: err.message });
          else send({ t: 'mkdir-ok', id: msg.id });
        });
        break;
    }
  });
  ws.on('close', closeAll);
  ws.on('error', closeAll);
}
