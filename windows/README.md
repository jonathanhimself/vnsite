# vnsite para Windows

App de escritorio Windows, monousuario y sin contraseña, además de la web
y de la app GTK de Debian. Prototipo en rama, sin mergear a `main` hasta
probarlo en un Windows real.

## Arquitectura elegida

Tauri v2 con WebView2 (el motor de Edge, ya presente en Windows 10 y 11):
la ventana nativa levanta el backend Node de vnsite en `127.0.0.1` con un
puerto libre, en modo monousuario (`VNSITE_SINGLE_USER=1`), y muestra el
cliente web de siempre embebido. Es el equivalente exacto de la app GTK
(`gtk/`), cambiando GTK/WebKitGTK por Tauri/WebView2.

- **Reutilización total**: VNC (noVNC), RDP (IronRDP WASM + proxy
  RDCleanPath), SSH/SFTP/Terminal sync, libreta con grupos, importar/
  exportar JSON, ayuda integrada con su flecha «Ayuda» e intro animada
  funcionan igual que en la web y en la .deb, sin duplicar lógica. El
  frontend compartido no cambia: el puente de guardar la libreta se
  inyecta desde Rust con la misma forma que el puente GTK
  (`window.webkit.messageHandlers.vnsiteSaveFile`), y abre el diálogo
  nativo de Windows para elegir carpeta y nombre.
- **Node empaquetado**: vnsite necesita Node >= 22.5 (`node:sqlite`) y no
  se puede dar por hecho que el PC lo tenga, así que Node 22 viaja como
  sidecar (`externalBin`) dentro del instalador, sin ventana de consola.
- **Datos locales**: `%LOCALAPPDATA%\vnsite`, libreta separada de la web
  y de la .deb, sin sincronizar. Para llevarla de un sitio a otro está
  importar/exportar JSON, con la opción cifrada con frase de paso.
- **Portapapeles**: en loopback el origen es contexto seguro, así que la
  Clipboard API debería funcionar directa en WebView2 igual que en la
  .deb. Pendiente de confirmar en Windows real.
- **Seguridad**: el backend solo escucha en loopback y aborta si se le
  pide monousuario fuera de ahí; la página solo puede invocar el comando
  de guardar (`allow-save-file`) y solo desde `http://127.0.0.1:*`
  (capabilities/default.json). Los enlaces externos van al navegador del
  sistema. Sin contraseña de app: quien tenga tu sesión de Windows
  abierta puede abrir vnsite y conectar con las credenciales guardadas en
  la libreta. Es el mismo trato que la .deb.
- **Una sola instancia**: abrirla otra vez enfoca la ventana existente.
  Al cerrar la ventana muere el backend local.

## Instalar (cuando haya instalador)

El workflow de GitHub Actions está en `windows/ci/windows.yml` y compila
en un runner Windows, dejando los instaladores como artefacto
`vnsite-windows-instaladores`: un `.exe` NSIS (instalación por usuario,
sin pedir administrador) y un `.msi`. Para activarlo hay que copiarlo una
sola vez a `.github/workflows/windows.yml` (la integración de Muse no
tiene permiso de workflows en GitHub; se puede hacer desde la web de
GitHub o con un `git push` tuyo). Una vez copiado, se lanza a mano desde
la pestaña Actions o solo al tocar `windows/` en un PR.

**Sin firma de código**, así que SmartScreen avisará al instalar:
«Más información» → «Ejecutar de todas formas». Firmar exigiría un
certificado de firma de código; queda fuera del prototipo.

## Compilar en tu PC Windows

Requisitos: Rust estable, Visual Studio Build Tools con C++ (MSVC),
WebView2 Runtime (viene con Windows 10/11) y Node 22.

```powershell
# En la raíz del repo: dependencias del backend (van en el instalador)
npm ci --omit=dev

cd windows
npm install
# Node sidecar e iconos desde el logo
powershell -ExecutionPolicy Bypass -File scripts/prepare-sidecar.ps1
npm run icons
# Desarrollo (ventana con el cliente local)
npm run dev
# Instaladores NSIS + MSI en src-tauri/target/release/bundle/
npm run build
```

## Qué está probado y qué falta

Probado desde Linux: tests del repo en verde, incluido
`test/windows-app.test.js`, que fija la configuración (Tauri, NSIS/MSI,
sidecar, recursos, capacidad mínima y puente de guardar). El workflow
compila además los tests Rust de validación del puente.

Falta probar en Windows real, porque desde este entorno no se puede
generar ni ejecutar el instalador:

- Que el instalador NSIS/MSI se genera y la app arranca con su intro.
- VNC, RDP con diálogo de credenciales NLA y SSH contra equipos reales.
- Portapapeles compartido VNC/RDP en WebView2.
- Diálogo nativo al exportar la libreta y su aviso de guardado.
- Que al cerrar la ventana no queda ningún `node.exe` huérfano.
