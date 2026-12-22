# vnsite GTK para Debian

App de escritorio GTK4, monousuario y sin contraseña, además de la web.

## Arquitectura elegida

La ventana GTK (Python + PyGObject) embebe WebKitGTK y levanta el backend
Node de vnsite en `127.0.0.1` con un puerto libre, en modo monousuario
(`VNSITE_SINGLE_USER=1`): sin pantalla de login, un solo usuario local,
datos en `~/.local/share/vnsite` y el servicio solo escucha en loopback
(el servidor aborta si se le pide ese modo fuera de loopback).

Por qué así y no un cliente nativo:

- **Reutilización total**: VNC (noVNC), RDP (IronRDP WASM + proxy
  RDCleanPath), SSH/SFTP/Terminal sync, libreta, portapapeles compartido
  y diálogo de novedades funcionan igual que en la web, sin duplicar
  lógica ni mantener dos clientes.
- **Portapapeles**: en loopback el origen es contexto seguro, así que la
  Clipboard API funciona directa (en la web por HTTP interno degradaba a
  panel de copiar con un clic). La app además habilita el acceso JS al
  portapapeles en WebKitGTK.
- **Rendimiento**: el trabajo pesado ya lo hacen noVNC/IronRDP en el
  motor web; WebKitGTK es el mismo motor que GNOME Web. Un cliente
  nativo GTK (GtkVnc + FreeRDP + VTE) sería otro producto entero.
- **Empaquetado**: `.deb` con dependencias GTK/WebKit del sistema y
  Node 22 incluido, porque Debian trae Node < 22.5 y vnsite usa
  `node:sqlite`.

Cambios en código compartido (mínimos): modo `VNSITE_SINGLE_USER` en
`server.js`/`db.js` y ocultar Salir/Usuarios en ese modo en
`public/app.js`. La web multiusuario no cambia de comportamiento.

## Instalar en Debian

```sh
# Construir el paquete (en el repo, con npm y dpkg-deb):
sh gtk/build-deb.sh
# Instalar:
sudo apt install ./vnsite-gtk_0.1.0_amd64.deb
# Abrir desde el menú de aplicaciones (vnsite) o:
vnsite-gtk
```

Dependencias que apt resuelve: `python3`, `python3-gi`,
`gir1.2-gtk-4.0` y `gir1.2-webkit-6.0` (Debian 13) o
`gir1.2-webkit2-4.1` (Debian 12). Sin Node del sistema: va incluido.

## Desarrollo sin empaquetar

```sh
npm ci --omit=dev
sudo apt install python3-gi gir1.2-gtk-4.0 gir1.2-webkit-6.0
python3 gtk/vnsite_gtk.py
```

Necesita Node >= 22.5 en el PATH (o el del `.deb` instalado).

## Alcance y límites de la v1

- Libreta y sesiones VNC/RDP/SSH como en la web, icono y entrada de menú.
- Una sola instancia; al cerrar la ventana muere el backend local.
- La libreta es local y nueva: no se sincroniza con la web de
  10.1.15.44 (importar/exportar queda para otra versión).
- Sin contraseña de app: quien tenga tu sesión de escritorio abierta
  puede abrir vnsite y conectar con las credenciales guardadas en la
  libreta (cifradas en reposo con clave en `~/.local/share/vnsite`,
  permisos 700/600). Es el trato pedido: monousuario sin contraseña.
