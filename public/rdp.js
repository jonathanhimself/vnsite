// Lógica pura de conexión RDP: modo de autenticación y mensajes de error.
// Sin DOM ni red: se puede probar con node --test (ver test/rdp.test.js).

// Con usuario Y contraseña usamos CredSSP/NLA: el servidor autentica antes
// de mostrar el escritorio y entra directo. Si falta cualquiera de los dos,
// CredSSP no puede funcionar (autenticaría con credenciales vacías y el
// servidor corta la conexión, lo que parecía un PC apagado), así que se
// conecta sin NLA, solo con TLS (PROTOCOL_SSL): el servidor muestra su
// propia pantalla de inicio de sesión, como con cualquier cliente RDP sin
// credenciales guardadas. Si el destino impone NLA, rechazará la
// negociación y describeRdpError lo explicará.
export function rdpAuthMode(username, password) {
  const hasUser = typeof username === 'string' && username.trim() !== '';
  const hasPassword = typeof password === 'string' && password !== '';
  if (hasUser && hasPassword) return { mode: 'credssp', enableCredssp: true };
  return { mode: 'logon-screen', enableCredssp: false };
}

const NLA_PATTERNS = [
  /requires enhanced rdp security with credssp/i,
  /hybrid[_ ]?required/i,
  /negotiation failure/i,
  /credssp.*required/i,
  /nla.*required/i,
  /ssl_with_user_auth_required/i,
];
const AUTH_PATTERNS = [
  /logon[_ ]failure/i,
  /0xc00000(6d|6e|6f|70|71|72|93)|0xc00002(24|34)/i,
  /access denied/i,
  /unknown credentials/i,
  /no credentials/i,
  /pre-?authentication information was invalid/i,
  /invalid credentials/i,
  /authentication failed/i,
  /credssp.*(error|failed|denied)/i,
  /account.*(locked|disabled|expired)/i,
];
const UNREACHABLE_PATTERNS = [
  /connection refused/i,
  /host unreachable/i,
  /network unreachable/i,
  /timed? ?out/i,
  /bad gateway/i,
  /websocket (closed|connection failed)/i,
  /couldn't open websocket/i,
  /econnrefused|ehostunreach|enetunreach|etimedout|econnreset/i,
];
const TLS_PATTERNS = [/tls/i, /certificate/i, /handshake failed/i];

// Clasifica el error para decidir el siguiente paso del flujo tipo
// Remmina/mstsc: sin credenciales se intenta primero mostrar el logon del
// destino; si el servidor impone NLA, en vez de enseñar un error se piden
// usuario/contraseña/dominio en un diálogo y se reintenta una vez con
// CredSSP. Cancelar el diálogo cierra limpio, sin error.
// IronRDP WASM no lanza un Error con .message: lanza un objeto IronError
// con kind() (IronErrorKind) y backtrace(). Sin leer eso, String(err) es
// «[object Object]», ningún patrón casa y el diálogo de credenciales nunca
// se abría (visto contra 10.5.10.10 el 2026-12-22: error genérico truncado).
// Kinds: 0 General, 1 WrongPassword, 2 LogonFailure, 3 AccessDenied,
// 4 RDCleanPath, 5 ProxyConnect, 6 NegotiationFailure.
export function ironErrorKind(err) {
  try {
    if (err && typeof err.kind === 'function') {
      const k = err.kind();
      if (typeof k === 'number') return k;
    }
  } catch { /* objeto ya liberado */ }
  return null;
}

export function classifyRdpError(err) {
  const kind = ironErrorKind(err);
  if (kind === 6) return 'nla-required';
  if (kind === 1 || kind === 2 || kind === 3) return 'auth';
  if (kind === 5) return 'unreachable';
  const detail = errorText(err);
  if (NLA_PATTERNS.some((re) => re.test(detail))) return 'nla-required';
  if (AUTH_PATTERNS.some((re) => re.test(detail))) return 'auth';
  if (UNREACHABLE_PATTERNS.some((re) => re.test(detail))) return 'unreachable';
  if (TLS_PATTERNS.some((re) => re.test(detail))) return 'tls';
  return 'other';
}

export function shouldPromptRdpCredentials({ mode, err, alreadyPrompted = false } = {}) {
  if (alreadyPrompted || mode !== 'logon-screen') return false;
  const kind = classifyRdpError(err);
  return kind === 'nla-required' || kind === 'auth';
}

// Acepta «DOMINIO\usuario» y «.\usuario» (cuenta local, como mstsc) en el
// campo usuario si no hay dominio aparte. El dominio «.» significa cuenta
// local del equipo destino: a CredSSP se le pasa vacío, no el punto
// literal, que algunos servidores rechazan con STATUS_LOGON_FAILURE
// aunque la contraseña sea buena.
// «usuario@dominio» (UPN) se deja intacto como usuario y sin dominio:
// es así como lo presenta mstsc a CredSSP; partirlo en usuario+dominio
// DNS hace que algunos servidores lo rechacen.
export function splitRdpUsername(username = '', domain = '') {
  const user = String(username || '').trim();
  let dom = String(domain || '').trim();
  if (dom === '.') dom = '';
  if (!dom && user.includes('\\')) {
    const [d, ...rest] = user.split('\\');
    return { username: rest.join('\\'), domain: d === '.' ? '' : d };
  }
  return { username: user, domain: dom };
}

// CredSSP devuelve el NTSTATUS de Windows en el error. Cada causa tiene su
// código: STATUS_LOGON_FAILURE (0xc000006d) es usuario o contraseña
// incorrectos, NO cuenta bloqueada (eso es 0xc0000234) ni contraseña
// caducada (0xc0000071). Distinguirlo evita buscar bloqueos que no hay.
const NTSTATUS_HINTS = [
  [/0xc000006d/i, 'Windows dice que el usuario o la contraseña no son correctos para ese equipo (no es un bloqueo de cuenta: eso daría otro código). Revisa el nombre exacto de la cuenta en ese PC —en un Windows en francés la local suele ser «Administrateur», no «administrator»— o prueba «.\\usuario» para cuenta local y «DOMINIO\\usuario» si es de dominio.'],
  [/0xc0000234/i, 'La cuenta está bloqueada en ese equipo; hay que desbloquearla allí o esperar a que caduque el bloqueo.'],
  [/0xc0000072/i, 'La cuenta está deshabilitada en ese equipo.'],
  [/0xc0000071|0xc0000224/i, 'La contraseña ha caducado o debe cambiarse en ese equipo antes de entrar por RDP.'],
  [/0xc0000193/i, 'La cuenta ha caducado.'],
  [/0xc000006f/i, 'Fuera del horario de inicio de sesión permitido para esa cuenta.'],
  [/0xc0000070/i, 'Esa cuenta no puede iniciar sesión desde este equipo (restricción de estación).'],
  [/0xc000006e/i, 'Restricción de cuenta: revisa horario, estación y tipo de inicio de sesión permitidos.'],
];

export function ntstatusHint(detail = '') {
  const found = NTSTATUS_HINTS.find(([re]) => re.test(detail));
  return found ? found[1] : '';
}

function errorText(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  if (err.message) return String(err.message);
  // IronError: el detalle vive en backtrace(), no en message.
  try {
    if (typeof err.backtrace === 'function') {
      const bt = String(err.backtrace() || '').trim();
      // La primera línea suele ser el mensaje; el resto es la pila.
      if (bt) return bt.split('\n').find((l) => l.trim()) || bt;
    }
  } catch { /* objeto ya liberado */ }
  const kind = ironErrorKind(err);
  if (kind !== null) return `IronError kind ${kind}`;
  const s = String(err);
  return s === '[object Object]' ? '' : s;
}

// Traduce el error crudo de IronRDP/el proxy a un mensaje claro en español,
// distinguiendo: destino inalcanzable, NLA exigido por el servidor,
// credenciales rechazadas, TLS y resto. Nunca sugiere «PC offline» cuando
// el fallo es de autenticación.
export function describeRdpError(err, { host = '', port = '', hasCredentials = false } = {}) {
  const detail = errorText(err).trim();
  const target = host ? `${host}:${port}` : 'el destino';
  const suffix = detail && !/^IronError kind \d+$/.test(detail)
    ? ` (${detail.slice(0, 200)})` : '';
  const kind = classifyRdpError(err);
  if (kind === 'nla-required') {
    return `El servidor ${target} exige autenticación previa (NLA/CredSSP): `
      + 'informa usuario y contraseña para conectar. Sin credenciales no puede '
      + 'mostrar su pantalla de inicio de sesión.';
  }
  if (kind === 'auth') {
    if (!hasCredentials) {
      return `El servidor ${target} rechazó la conexión sin credenciales (NLA/CredSSP): `
        + 'informa usuario y contraseña para conectar.';
    }
    const hint = ntstatusHint(detail);
    return `Autenticación rechazada por ${target}: revisa usuario y contraseña.`
      + (hint ? ` ${hint}` : '') + suffix;
  }
  if (kind === 'unreachable') {
    return `No se pudo alcanzar ${target}: revisa que el equipo esté encendido, `
      + `la IP y el puerto, y que Escritorio remoto esté activado.${suffix}`;
  }
  if (kind === 'tls') {
    return `Error de TLS al conectar con ${target}.${suffix}`;
  }
  return `No se pudo conectar por RDP a ${target}.${suffix}`;
}
