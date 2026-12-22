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
  /logon failure/i,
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
export function classifyRdpError(err) {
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

// Acepta «DOMINIO\usuario» en el campo usuario si no hay dominio aparte.
export function splitRdpUsername(username = '', domain = '') {
  const user = String(username || '').trim();
  const dom = String(domain || '').trim();
  if (!dom && user.includes('\\')) {
    const [d, ...rest] = user.split('\\');
    return { username: rest.join('\\'), domain: d };
  }
  return { username: user, domain: dom };
}

function errorText(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  return String(err.message || err);
}

// Traduce el error crudo de IronRDP/el proxy a un mensaje claro en español,
// distinguiendo: destino inalcanzable, NLA exigido por el servidor,
// credenciales rechazadas, TLS y resto. Nunca sugiere «PC offline» cuando
// el fallo es de autenticación.
export function describeRdpError(err, { host = '', port = '', hasCredentials = false } = {}) {
  const detail = errorText(err).trim();
  const target = host ? `${host}:${port}` : 'el destino';
  const suffix = detail ? ` (${detail.slice(0, 200)})` : '';
  if (NLA_PATTERNS.some((re) => re.test(detail))) {
    return `El servidor ${target} exige autenticación previa (NLA/CredSSP): `
      + 'informa usuario y contraseña para conectar. Sin credenciales no puede '
      + 'mostrar su pantalla de inicio de sesión.';
  }
  if (AUTH_PATTERNS.some((re) => re.test(detail))) {
    return hasCredentials
      ? `Autenticación rechazada por ${target}: revisa usuario y contraseña.${suffix}`
      : `El servidor ${target} rechazó la conexión sin credenciales (NLA/CredSSP): `
        + 'informa usuario y contraseña para conectar.';
  }
  if (UNREACHABLE_PATTERNS.some((re) => re.test(detail))) {
    return `No se pudo alcanzar ${target}: revisa que el equipo esté encendido, `
      + `la IP y el puerto, y que Escritorio remoto esté activado.${suffix}`;
  }
  if (TLS_PATTERNS.some((re) => re.test(detail))) {
    return `Error de TLS al conectar con ${target}.${suffix}`;
  }
  return `No se pudo conectar por RDP a ${target}.${suffix}`;
}
