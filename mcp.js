// Servidor MCP (Model Context Protocol) de vnsite — spike.
//
// Transporte: Streamable HTTP sin estado, JSON-RPC 2.0 en POST /mcp.
// Autorización: token Bearer (VNSITE_MCP_TOKEN). El agente solo puede
// tocar entradas que ya existen en la libreta del usuario asociado al
// token (VNSITE_MCP_USER, o el usuario local en modo monousuario/.deb):
// no hay destinos arbitrarios y los secretos nunca salen de vnsite, se
// usan por dentro para conectar por SSH.
//
// Herramientas del spike: listar la libreta, info de una entrada,
// comprobar alcance TCP (VNC/RDP/SSH), ejecutar un comando SSH y listar
// una carpeta por SFTP. Captura de pantalla VNC y acciones RDP quedan
// fuera: hoy el cliente RFB/IronRDP vive en el navegador; haría falta
// un cliente RFB en el servidor (ver docs/mcp.md).
import net from 'node:net';
import { Client } from 'ssh2';
import { q, decryptSecret } from './db.js';

export const MCP_TOOLS = [
  {
    name: 'list_entries',
    description: 'Lista las entradas de la libreta de vnsite (sin secretos): id, nombre, protocolo, host, puerto y usuario.',
    inputSchema: { type: 'object', properties: {
      protocol: { type: 'string', enum: ['vnc', 'rdp', 'ssh'], description: 'Filtrar por protocolo (opcional)' },
    } },
  },
  {
    name: 'entry_info',
    description: 'Detalle de una entrada de la libreta por id o nombre exacto (sin secretos).',
    inputSchema: { type: 'object', properties: {
      entryId: { type: 'number' }, name: { type: 'string' },
    } },
  },
  {
    name: 'tcp_check',
    description: 'Comprueba si el puerto de una entrada (VNC/RDP/SSH) responde por TCP.',
    inputSchema: { type: 'object', properties: {
      entryId: { type: 'number' }, name: { type: 'string' },
      timeoutMs: { type: 'number', description: 'Por defecto 3000, máx. 10000' },
    } },
  },
  {
    name: 'ssh_exec',
    description: 'Ejecuta un comando en una entrada SSH de la libreta usando sus credenciales guardadas. Devuelve stdout, stderr y código de salida. Pide aprobación al usuario antes de comandos que modifiquen el sistema.',
    inputSchema: { type: 'object', required: ['command'], properties: {
      entryId: { type: 'number' }, name: { type: 'string' },
      command: { type: 'string' },
      timeoutMs: { type: 'number', description: 'Por defecto 30000, máx. 120000' },
    } },
  },
  {
    name: 'ssh_list_files',
    description: 'Lista una carpeta remota por SFTP en una entrada SSH de la libreta.',
    inputSchema: { type: 'object', properties: {
      entryId: { type: 'number' }, name: { type: 'string' },
      path: { type: 'string', description: 'Por defecto la carpeta personal (.)' },
    } },
  },
];

const publicEntry = (e) => ({
  id: e.id, name: e.name, protocol: e.protocol, host: e.host,
  port: e.port, username: e.username || '',
  hasPassword: !!(e.has_password ?? e.password_enc),
  hasKey: !!(e.has_key ?? e.ssh_key_enc),
  favorite: !!e.favorite,
});

function findEntry(user, args) {
  if (args.entryId) {
    const e = q.entryById(Number(args.entryId), user.id);
    if (e) return e;
  }
  if (args.name) {
    const all = q.listEntriesFull(user.id);
    const exact = all.filter((e) => e.name.toLowerCase() === String(args.name).toLowerCase());
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) throw new Error(`Hay ${exact.length} entradas llamadas «${args.name}»; usa entryId`);
  }
  throw new Error('Entrada no encontrada en la libreta; usa list_entries primero');
}

function sshConfig(entry) {
  if (entry.protocol !== 'ssh') throw new Error(`La entrada «${entry.name}» es ${entry.protocol}, no ssh`);
  let privateKey; let passphrase;
  if (entry.ssh_key_enc) {
    const saved = JSON.parse(decryptSecret(entry.ssh_key_enc));
    privateKey = saved.key || undefined;
    passphrase = saved.passphrase || undefined;
  }
  return {
    host: entry.host, port: entry.port, username: entry.username,
    password: decryptSecret(entry.password_enc) || undefined,
    privateKey, passphrase, readyTimeout: 20000, hostVerifier: () => true,
  };
}

function withSsh(entry, fn) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    conn.on('ready', () => fn(conn, resolve, reject));
    conn.on('error', reject);
    try { conn.connect(sshConfig(entry)); } catch (e) { reject(e); }
  });
}

const clamp = (v, def, max) => Math.min(Math.max(Number(v) || def, 100), max);

export async function callTool(user, name, args = {}) {
  switch (name) {
    case 'list_entries': {
      let entries = q.listEntries(user.id).map(publicEntry);
      if (args.protocol) entries = entries.filter((e) => e.protocol === args.protocol);
      return { entries };
    }
    case 'entry_info':
      return { entry: publicEntry(findEntry(user, args)) };
    case 'tcp_check': {
      const e = findEntry(user, args);
      const timeoutMs = clamp(args.timeoutMs, 3000, 10000);
      const started = Date.now();
      const reachable = await new Promise((resolve) => {
        const sock = net.connect({ host: e.host, port: e.port });
        const done = (v) => { sock.destroy(); resolve(v); };
        sock.setTimeout(timeoutMs, () => done(false));
        sock.on('connect', () => done(true));
        sock.on('error', () => done(false));
      });
      return { entry: publicEntry(e), reachable, ms: Date.now() - started };
    }
    case 'ssh_exec': {
      const e = findEntry(user, args);
      const command = String(args.command || '').trim();
      if (!command) throw new Error('Falta command');
      const timeoutMs = clamp(args.timeoutMs, 30000, 120000);
      q.touchEntry(e.id, user.id);
      return withSsh(e, (conn, resolve, reject) => {
        const timer = setTimeout(() => { conn.end(); reject(new Error(`Timeout tras ${timeoutMs} ms`)); }, timeoutMs);
        conn.exec(command, (err, stream) => {
          if (err) { clearTimeout(timer); conn.end(); return reject(err); }
          let stdout = ''; let stderr = '';
          stream.on('data', (d) => { stdout += d; });
          stream.stderr.on('data', (d) => { stderr += d; });
          stream.on('close', (code) => {
            clearTimeout(timer); conn.end();
            resolve({ entry: publicEntry(e), command, exitCode: code ?? null,
              stdout: stdout.slice(0, 100000), stderr: stderr.slice(0, 20000) });
          });
        });
      });
    }
    case 'ssh_list_files': {
      const e = findEntry(user, args);
      const dir = String(args.path || '.');
      q.touchEntry(e.id, user.id);
      return withSsh(e, (conn, resolve, reject) => {
        conn.sftp((err, sftp) => {
          if (err) { conn.end(); return reject(err); }
          sftp.readdir(dir, (err2, list) => {
            conn.end();
            if (err2) return reject(err2);
            resolve({ entry: publicEntry(e), path: dir, files: list.map((f) => ({
              name: f.filename, isDir: f.longname.startsWith('d'),
              size: f.attrs.size, mtime: f.attrs.mtime * 1000,
            })).sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name)) });
          });
        });
      });
    }
    default:
      throw new Error(`Herramienta desconocida: ${name}`);
  }
}

// JSON-RPC 2.0: devuelve la respuesta o null para notificaciones.
export async function handleMcpMessage(user, msg) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
  }
  if (msg.id === undefined || msg.id === null) return null; // notificación
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  try {
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: msg.params?.protocolVersion || '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'vnsite', version: '1.0.1-spike-mcp' },
          instructions: 'Libreta y acceso SSH de vnsite. Solo entradas guardadas; los secretos nunca salen. Pide aprobación antes de comandos que modifiquen un sistema.',
        });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: MCP_TOOLS });
      case 'tools/call': {
        const out = await callTool(user, msg.params?.name, msg.params?.arguments || {});
        return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
          structuredContent: out });
      }
      default:
        return { jsonrpc: '2.0', id: msg.id,
          error: { code: -32601, message: `Método no soportado: ${msg.method}` } };
    }
  } catch (err) {
    if (msg.method === 'tools/call') {
      return reply({ isError: true,
        content: [{ type: 'text', text: `Error: ${err.message}` }] });
    }
    return { jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } };
  }
}
