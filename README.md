# vnsite

Cliente VNC web mínimo: introduces una IP (o host) y un puerto, y la conexión
VNC se hace desde el navegador. Si el servidor pide usuario o contraseña, se
piden en la propia página durante el handshake.

## Cómo funciona

Un navegador no puede abrir sockets TCP en bruto, así que la app tiene dos piezas:

- **Navegador**: [noVNC](https://novnc.com/) ejecuta el protocolo RFB completo
  en JavaScript, incluida la autenticación. Las contraseñas de la libreta
  se guardan cifradas en el servidor (ver abajo).
- **Servidor** (`server.js`, Node): sirve la página y hace de puente
  WebSocket ↔ TCP hacia el servidor VNC que indiques. Solo retransmite bytes.

## Seguridad VNC soportada

La que soporta noVNC 1.7: sin autenticación (None), VNC Authentication
(clásica, solo contraseña), Tight, VeNCrypt (subtipo Plain, usuario +
contraseña), RA2ne, XVP, ARD (Apple Remote Desktop) y MSLogon II / UnixLogon
(usuario + contraseña). No soporta, entre otros, VeNCrypt con TLS/X509 ni
autenticación Kerberos/GSSAPI; si un servidor solo ofrece esos tipos, la
conexión fallará en el handshake y la página mostrará el error.

## Libreta de direcciones con grupos

Cada usuario tiene su libreta de ordenadores. Además de la columna lateral
para conectar rápido, el botón **«Libreta»** encima de esa columna despliega la
libreta como panel deslizante desde la izquierda, hasta unos dos tercios de
la pantalla (se cierra con **«Cerrar libreta»**, con Esc, pulsando fuera o
sola al abrir una conexión desde ahí), donde los ordenadores se organizan en
**grupos y subgrupos anidados sin límite** y con nombres libres (por
ejemplo «Francia» → «marketing» → «contabilidad» → …). Desde ahí se crean
grupos, subgrupos y PCs dentro de un grupo, se renombra y se mueve todo
entre grupos, y se conecta. Borrar un grupo nunca borra nada: sus
subgrupos y ordenadores suben al grupo padre o quedan sin grupo. Igual en
la web multiusuario (grupos privados por usuario) y en la app GTK
monousuario.

### Importar y exportar la libreta (JSON)

En la cabecera del panel de la libreta, **⬆ Exportar** guarda la libreta
completa (grupos, subgrupos y ordenadores) en un archivo JSON versionado
(`format: "vnsite-address-book"`, `version: 1`) eligiendo carpeta y nombre
donde el navegador lo permite (`showSaveFilePicker`; en la app GTK, diálogo
nativo de guardar; si no, descarga normal), y **⬇ Importar** la carga
desde un archivo así, fusionándola con la libreta actual sin borrar nada:
los grupos cuya ruta ya existe se reutilizan y los ordenadores duplicados
se saltan, con un resumen al terminar.

Por defecto las contraseñas y claves SSH guardadas **no** viajan en el
archivo (solo se marca `hasPassword` / `hasSshKey`). Si marcas
«Incluir contraseñas y claves SSH», el archivo va cifrado con una frase de
paso que solo tú conoces (`version: 2`, AES-256-GCM con clave derivada por
PBKDF2-HMAC-SHA256, 600.000 iteraciones): sin esa frase no se puede leer
ni importar, y al importarlo las contraseñas quedan guardadas cifradas en
destino como las demás. Sirve para llevar la libreta entre la web y la app
de escritorio.

## Ejecutar

Con Docker:

```bash
docker compose up --build -d
# http://localhost:6080
```

Sin Docker (Node 18+):

```bash
npm ci
npm start
```

## Proteger la propia página (recomendado)

Quien pueda abrir vnsite puede intentar conectar a cualquier servidor VNC
alcanzable desde la máquina donde corre. Protege la página con usuario y
contraseña propios:

```bash
VNSITE_USER=jon VNSITE_PASSWORD=una-clave-larga docker compose up -d
```

Sin esas variables, la página queda abierta y el servidor avisa por consola.

## Uso

- Puerto habitual: 5900 (display :0), 5901 (:1), 5902 (:2)…
- Usuario y contraseña del formulario son opcionales: si los dejas vacíos y
  el servidor los pide, aparecerá un diálogo para introducirlos.
- Incluye modo «solo ver», envío de Ctrl+Alt+Supr y pantalla completa.

## Resolución automática RDP

En una sesión RDP conectada, el botón **«Resolución automática RDP»** junto a
pantalla completa (azul cuando está activado) ajusta la resolución real del
escritorio remoto al área visible, incluida la resolución física en pantallas
HiDPI y en pantalla completa. También responde al abrir/cerrar la libreta y a
los cambios de tamaño de ventana. Está activado inicialmente por sesión; al
desactivarlo se conserva la última resolución remota y solo se escala la imagen.
En pantalla completa hay un interruptor equivalente en la esquina superior derecha.

No se reconecta ni se modifican las credenciales. Requiere que el servidor RDP
admita el canal Display Control; si no confirma el cambio, se mantiene la
imagen disponible y se informa en el estado. Se puede desactivar y volver a
activar para reintentar. VNC y SSH no cambian de comportamiento.

## Portapapeles compartido (VNC y RDP)

La casilla **«Portapapeles»** de la barra superior activa o desactiva el
portapapeles compartido; la elección se guarda por usuario en el servidor
(tabla `user_prefs`). Solo se comparte texto y el contenido nunca se guarda
ni se registra en logs.

- **VNC**: `clipboardPasteFrom` de noVNC (ClientCutText / extended
  clipboard según el servidor) y evento `clipboard` (ServerCutText).
- **RDP**: canal cliprdr de IronRDP (`remoteClipboardChangedCallback`,
  `forceClipboardUpdateCallback`, `onClipboardPaste`). Los callbacks se
  registran siempre y la casilla decide en cada momento, así se puede
  activar/desactivar sin reconectar.
- **Pegar en el remoto**: Ctrl+V (o Cmd+V / Shift+Insert) dentro de la
  sesión se intercepta, el texto se envía al portapapeles remoto y después
  se manda el Ctrl+V, para que pegue el texto nuevo.
- **Limitación HTTP**: la Clipboard API del navegador exige contexto seguro
  (HTTPS o localhost). Servida por HTTP en IP interna, vnsite degrada con
  elegancia: el pegado local funciona capturando el evento `paste`, y el
  texto copiado en el remoto se muestra en un panel para copiarlo con un
  clic. En HTTPS/localhost la sincronización es automática en ambos sentidos.

## Diálogo de novedades

Al entrar, si el usuario aún no ha visto la versión de novedades actual
(constante `WHATS_NEW_VERSION` en `public/clipboard.js`), se muestra un
diálogo anunciándola una sola vez; al cerrarlo se marca como vista en el
servidor (`user_prefs.whats_new_seen`, con respaldo en localStorage).
Para anunciar la siguiente novedad: actualizar el texto del diálogo en
`public/index.html` y cambiar la constante de versión.

## App de escritorio GTK para Debian

Además de la web, este mismo repo (una sola rama `main` para la webapp y
la app de escritorio) incluye una app GTK4 para Debian, monousuario y sin
contraseña: la ventana embebe el cliente web de siempre y levanta el
backend en `127.0.0.1` en modo monousuario, así que VNC, RDP, SSH, la
libreta y el portapapeles funcionan igual que en la web. Los datos son
locales, en `~/.local/share/vnsite`, y no se sincronizan con la web.

Construir e instalar el paquete `.deb`:

```sh
sh gtk/build-deb.sh
sudo apt install ./vnsite-gtk_0.1.0_amd64.deb
vnsite-gtk   # o desde el menú de aplicaciones
```

Detalle de arquitectura, dependencias y límites en
[gtk/README.md](gtk/README.md).

## App de escritorio Windows (prototipo)

El equivalente Windows de la app GTK, con Tauri y WebView2: ventana
nativa monousuario sin contraseña que levanta el backend en `127.0.0.1`
con Node empaquetado como sidecar, datos locales en
`%LOCALAPPDATA%\vnsite` e instaladores NSIS y MSI compilados por GitHub
Actions. Prototipo en rama, pendiente de probar en un Windows real.
Detalle en [windows/README.md](windows/README.md).

## Tests

```bash
npm test   # node --test test/*.test.js (lógica de portapapeles/novedades y preferencias)
```

## Licencia

MIT © 2026 Jonathan Gutierrez. Ver [LICENSE](LICENSE).
