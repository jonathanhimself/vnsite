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
